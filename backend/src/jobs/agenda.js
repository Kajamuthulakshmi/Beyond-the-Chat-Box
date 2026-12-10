import { Agenda } from 'agenda';
import { MongoBackend } from '@agendajs/mongo-backend';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { Approval, Run } from '../models/index.js';
import { sleepAbortable } from '../integrations/httpRetry.js';
import {
  createApprovalRequest,
  formatApprovalNotificationText
} from '../services/approvalService.js';
import { recordAuditEvent } from '../services/audit.js';
import { executeTool } from '../tools/gateway.js';

export const REMINDER_JOB_NAME = 'send-deadline-reminder';

const REGISTERED_STATUS_RE = /^(registered|applied|submitted|completed|yes)$/i;
const RETRYABLE_TOOL_ERROR_CODES = new Set(['RATE_LIMITED', 'TIMEOUT', 'EXTERNAL_API_ERROR']);

let agendaInstance = null;

async function executeReadWithBackoff(toolParams, { maxAttempts = 3, baseDelayMs = 200 } = {}) {
  let lastRes = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await executeTool(toolParams);
    if (res.ok) return res;
    lastRes = res;
    if (!RETRYABLE_TOOL_ERROR_CODES.has(res.error?.code) || attempt >= maxAttempts) {
      return res;
    }
    await sleepAbortable(baseDelayMs * Math.pow(2, attempt - 1), null);
  }
  return lastRes;
}

/**
 * Core processor for a persisted deadline-reminder job:
 * 1. Reads tracker rows and student records strictly via executeTool().
 * 2. Skips registered students and identifies non-registered students.
 * 3. Creates a fresh Approval request (never emails students without approval).
 * 4. Notifies the coordinator via Telegram.
 */
export async function processDeadlineReminderJob(
  data,
  { gatewayOptions = {}, retryOptions = {} } = {}
) {
  const {
    runId,
    trackerTabName,
    company = 'Placement Drive',
    role = 'Candidate',
    deadlineIso = '',
    registrationLink = '',
    reminderKey = 'deadline'
  } = data || {};

  const run = await Run.findById(runId);
  if (!run) {
    logger.warn({ runId, reminderKey }, 'Reminder job skipped: run not found');
    return { ok: false, skipped: true, reason: 'run_not_found' };
  }

  const stepPrefix = `reminder-${reminderKey}`;

  // Prevent duplicate reminder approval creation if job somehow fires twice
  const existingApproval = await Approval.findOne({
    runId: run._id,
    stepId: stepPrefix,
    kind: 'reminder',
    toolName: 'gmail.sendEmail'
  }).lean();

  if (existingApproval) {
    logger.info({ runId: String(run._id), reminderKey }, 'Duplicate reminder execution skipped cleanly');
    return {
      ok: true,
      duplicateSkipped: true,
      approvalId: String(existingApproval._id)
    };
  }

  // 1. Read registration statuses from tracker tab strictly via gateway
  const trackerRes = await executeReadWithBackoff(
    {
      runId: run._id,
      stepId: `${stepPrefix}-read-tracker`,
      toolName: 'sheets.readTrackerRows',
      args: { tabName: trackerTabName },
      actor: 'agenda-reminder',
      ...gatewayOptions
    },
    retryOptions
  );

  if (!trackerRes.ok) {
    await recordAuditEvent({
      runId: run._id,
      stepId: stepPrefix,
      event: 'tool_call_failed',
      phase: 'reminder',
      toolName: 'sheets.readTrackerRows',
      status: 'failed',
      actor: 'agenda-reminder',
      errorCode: trackerRes.error?.code || 'REMINDER_READ_FAILED',
      error: trackerRes.error?.message || 'Failed to read tracker rows',
      rationale: `Reminder tracker read failed for ${trackerTabName}.`
    });
    return { ok: false, error: trackerRes.error };
  }

  // 2. Read student directory strictly via gateway to match contact details
  const studentsRes = await executeReadWithBackoff(
    {
      runId: run._id,
      stepId: `${stepPrefix}-read-students`,
      toolName: 'sheets.readStudents',
      args: {},
      actor: 'agenda-reminder',
      ...gatewayOptions
    },
    retryOptions
  );

  if (!studentsRes.ok) {
    return { ok: false, error: studentsRes.error };
  }

  const trackerRows = trackerRes.data?.rows || [];
  const allStudents = studentsRes.data?.students || [];
  const studentByRoll = new Map(allStudents.map((s) => [String(s.rollNo).trim(), s]));

  const skippedRegistered = [];
  const nonRegisteredRecipients = [];
  const sentKeys = new Set(run.sentRecipientKeys || []);

  // Restrict to students in the run's tracker (or eligibleRollNos fallback)
  const trackedEntries =
    trackerRows.length > 0
      ? trackerRows
      : (run.eligibilitySummary?.eligibleRollNos || [])
          .map((rollNo) => studentByRoll.get(rollNo))
          .filter(Boolean)
          .map((s) => ({ rollNo: s.rollNo, name: s.name, branch: s.branch, cgpa: s.cgpa, status: 'Eligible' }));

  for (const row of trackedEntries) {
    const rollNo = String(row.rollNo || '').trim();
    const statusStr = String(row.status || '').trim();
    if (REGISTERED_STATUS_RE.test(statusStr)) {
      skippedRegistered.push(rollNo);
      continue;
    }

    const student = studentByRoll.get(rollNo);
    if (!student?.email) continue;

    const emailLower = String(student.email).trim().toLowerCase();
    if (sentKeys.has(`reminder:${reminderKey}:${emailLower}`)) {
      continue;
    }

    nonRegisteredRecipients.push({
      rollNo: student.rollNo,
      name: student.name,
      email: emailLower
    });
  }

  await recordAuditEvent({
    runId: run._id,
    stepId: stepPrefix,
    event: 'reminder_scheduled',
    phase: 'reminder',
    toolName: 'agenda.reminderCheck',
    status: 'info',
    actor: 'agenda-reminder',
    rationale: `Evaluated registration status: ${skippedRegistered.length} registered (skipped), ${nonRegisteredRecipients.length} pending reminder.`,
    result: {
      trackerTabName,
      skippedRegisteredCount: skippedRegistered.length,
      pendingReminderCount: nonRegisteredRecipients.length
    }
  });

  if (nonRegisteredRecipients.length === 0) {
    return {
      ok: true,
      skippedRegisteredCount: skippedRegistered.length,
      pendingReminderCount: 0,
      approval: null
    };
  }

  // 3. Create fresh Approval (Option B: NEVER send reminder emails without approval!)
  const linkLine = registrationLink ? `\nRegistration Link: ${registrationLink}` : '';
  const reminderStep = {
    stepIndex: stepPrefix,
    stepId: stepPrefix,
    toolName: 'gmail.sendEmail',
    args: {
      subject: `[Reminder] ${company} (${role}) - Registration Deadline Approaching`,
      bodyTemplate: `Dear {{name}} ({{rollNo}}),\n\nThis is a gentle reminder to complete your registration for ${company} (${role}) before ${deadlineIso || 'the deadline'}.${linkLine}\n\nRegards,\nPlacement Cell`,
      recipients: nonRegisteredRecipients
    }
  };

  const approval = await createApprovalRequest({
    run,
    circular: { subject: `${company} - ${role}` },
    step: reminderStep,
    kind: 'reminder',
    actor: 'agenda-reminder'
  });

  // 4. Notify coordinator strictly via gateway
  await executeTool({
    runId: run._id,
    stepId: `notify-${stepPrefix}`,
    toolName: 'telegram.notifyCoordinator',
    args: {
      message: formatApprovalNotificationText(approval),
      severity: 'action_required',
      approvalId: String(approval._id)
    },
    actor: 'agenda-reminder',
    ...gatewayOptions
  });

  return {
    ok: true,
    skippedRegisteredCount: skippedRegistered.length,
    pendingReminderCount: nonRegisteredRecipients.length,
    approval
  };
}

/**
 * Initialize and start MongoDB-backed Agenda instance sharing the active Mongoose Db.
 */
export async function initAgenda({
  db = mongoose.connection.db,
  collection = 'agendaJobs',
  processEvery = '5 seconds',
  gatewayOptions = {},
  retryOptions = {},
  start = true
} = {}) {
  if (agendaInstance) {
    return agendaInstance;
  }
  if (!db) {
    throw new Error('MongoDB connection must be ready before initializing Agenda');
  }

  const backend = new MongoBackend({ mongo: db, collection });
  const agenda = new Agenda({
    backend,
    processEvery,
    defaultLockLifetime: 60000
  });

  agenda.define(REMINDER_JOB_NAME, async (job) => {
    const result = await processDeadlineReminderJob(job.attrs.data, {
      gatewayOptions,
      retryOptions
    });
    if (!result.ok && result.error?.code !== 'NOT_FOUND') {
      throw new Error(result.error?.message || 'Reminder job failed');
    }
  });

  agenda.on('error', (err) => {
    logger.error({ errMessage: err.message }, 'Agenda scheduler error');
  });

  agendaInstance = agenda;
  if (start) {
    await agenda.start();
    logger.info({ collection }, 'Agenda job runner started');
  }
  return agenda;
}

export function getAgenda() {
  return agendaInstance;
}

/**
 * Schedule a persistent MongoDB-backed reminder job before the circular deadline.
 * Uses Run.reminderJobId atomic locking + Agenda DB uniqueness check to prevent duplicates.
 */
export async function scheduleDeadlineReminder({
  run,
  deadlineIso,
  hoursBeforeDeadline = env.REMINDER_HOURS_BEFORE_DEADLINE,
  scheduleAtOverride = null,
  reminderKey = null,
  agenda = agendaInstance
}) {
  if (!agenda) {
    return { scheduled: false, reason: 'agenda_not_initialized' };
  }
  if (!run?._id || !deadlineIso) {
    return { scheduled: false, reason: 'missing_run_or_deadline' };
  }

  const deadlineMs = Date.parse(deadlineIso);
  if (Number.isNaN(deadlineMs)) {
    return { scheduled: false, reason: 'invalid_deadline' };
  }

  const resolvedKey = reminderKey || `deadline-${new Date(deadlineMs).toISOString().slice(0, 10)}`;

  // Atomic check-and-set on Run.reminderJobId prevents duplicate scheduling under concurrency
  const claimedRun = await Run.findOneAndUpdate(
    {
      _id: run._id,
      $or: [{ reminderJobId: '' }, { reminderJobId: null }, { reminderJobId: { $exists: false } }]
    },
    { $set: { reminderJobId: resolvedKey } },
    { new: true }
  );

  if (!claimedRun) {
    return { scheduled: false, duplicate: true, reminderKey: resolvedKey };
  }

  const defaultRunAt = new Date(deadlineMs - hoursBeforeDeadline * 60 * 60 * 1000);
  const when = scheduleAtOverride
    ? new Date(scheduleAtOverride)
    : defaultRunAt.getTime() <= Date.now()
      ? new Date(Date.now() + 500)
      : defaultRunAt;

  const rules = run.extractedRules || {};
  const job = await agenda.schedule(when, REMINDER_JOB_NAME, {
    runId: String(run._id),
    trackerTabName: run.trackerTabName || '',
    company: rules.company || 'Placement Drive',
    role: rules.role || 'Candidate',
    deadlineIso,
    registrationLink: rules.registrationLink || '',
    reminderKey: resolvedKey
  });

  await recordAuditEvent({
    runId: run._id,
    stepId: `schedule-${resolvedKey}`,
    event: 'reminder_scheduled',
    phase: 'reminder',
    toolName: 'agenda.schedule',
    status: 'info',
    actor: 'agenda-scheduler',
    rationale: `Scheduled persistent deadline reminder (${resolvedKey}) for ${when.toISOString()}.`,
    result: {
      jobId: String(job.attrs._id || ''),
      runAt: when.toISOString(),
      reminderKey: resolvedKey
    }
  });

  return {
    scheduled: true,
    reminderKey: resolvedKey,
    runAt: when,
    jobId: String(job.attrs._id || '')
  };
}

export async function stopAgenda({ drainTimeoutMs = 5000 } = {}) {
  if (!agendaInstance) return;
  const inst = agendaInstance;
  agendaInstance = null;
  try {
    await inst.drain({ timeout: drainTimeoutMs, closeConnection: false });
  } catch {
    await inst.stop(false);
  }
  logger.info('Agenda job runner stopped');
}
