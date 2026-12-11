import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { assertTestDatabase, connectDB, disconnectDB } from '../src/config/db.js';
import {
  Approval,
  AuditEvent,
  Circular,
  MockOutbox,
  Run,
  Student,
  ToolExecution
} from '../src/models/index.js';
import { parseEnv } from '../src/config/env.js';
import { getAgenda, initAgenda, processDeadlineReminderJob, scheduleDeadlineReminder, stopAgenda } from '../src/jobs/agenda.js';
import {
  isCronPollingActive,
  isPermittedCircularMessage,
  pollGmailOnce,
  startBackgroundServices,
  stopBackgroundServices
} from '../src/jobs/scheduler.js';
import { initializeServerRuntime } from '../src/server.js';
import { approveApproval } from '../src/services/approvalService.js';
import { generateSyntheticStudents, getSampleCirculars } from '../src/scripts/sampleData.js';
import * as mockGmail from '../src/tools/mocks/gmail.js';
import { toolRegistry } from '../src/tools/registry.js';

let mongoServer;
let cleanSample;

async function cleanCollections() {
  assertTestDatabase(mongoose.connection.name);
  await Promise.all([
    Run.deleteMany({}),
    AuditEvent.deleteMany({}),
    Approval.deleteMany({}),
    Circular.deleteMany({}),
    Student.deleteMany({}),
    ToolExecution.deleteMany({}),
    MockOutbox.deleteMany({}),
    mongoose.connection.db.collection('agendaJobs').deleteMany({})
  ]);
}

beforeAll(async () => {
  const testDbName = process.env.MONGODB_DB_NAME;
  assertTestDatabase(testDbName);
  if (process.env.MONGODB_TEST_URI) {
    await connectDB(process.env.MONGODB_TEST_URI, { dbName: testDbName });
  } else {
    mongoServer = await MongoMemoryServer.create();
    await connectDB(mongoServer.getUri(), { dbName: testDbName });
  }
});

beforeEach(async () => {
  await stopBackgroundServices();
  await cleanCollections();
  await Student.insertMany(generateSyntheticStudents('pilot.test@example.com'));
  cleanSample = getSampleCirculars().find((s) => s.gmailMessageId === 'sample-clean-01-nimbus');
});

afterEach(async () => {
  await stopBackgroundServices();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await stopBackgroundServices();
  if (mongoose.connection.readyState === 1) {
    await cleanCollections();
  }
  await disconnectDB();
  if (mongoServer) {
    await mongoServer.stop();
  }
});

describe('Phase 7: Background Runner, Duplicate Detection, and Persistent Reminders', () => {
  it('detects new circulars via Gmail polling, filters unrelated emails, skips duplicates, and blocks concurrent duplicate runs', async () => {
    await initAgenda({ start: false });

    // Seed one valid pending circular + one unrelated newsletter circular
    await Circular.create({
      ...cleanSample,
      gmailMessageId: 'poll-msg-nimbus-001',
      status: 'pending'
    });
    await Circular.create({
      gmailMessageId: 'poll-msg-spam-999',
      subject: 'Weekly Cafeteria Menu Update',
      sender: 'cafeteria@campus.example.com',
      rawText: 'Today lunch menu includes pasta.',
      status: 'pending'
    });

    const filterDeny = isPermittedCircularMessage(
      { sender: 'cafeteria@campus.example.com', subject: 'Weekly Cafeteria Menu Update' },
      { subjectKeywords: ['placement', 'recruitment', 'hiring', 'drive'] }
    );
    expect(filterDeny.permitted).toBe(false);

    // Run TWO concurrent poll cycles simultaneously
    const [poll1, poll2] = await Promise.all([
      pollGmailOnce({ mode: 'mock', llmOptions: { llmMode: 'mock' } }),
      pollGmailOnce({ mode: 'mock', llmOptions: { llmMode: 'mock' } })
    ]);

    const totalProcessed = poll1.processed.length + poll2.processed.length;
    expect(totalProcessed).toBe(1); // Strictly 1 Run created for poll-msg-nimbus-001

    const runs = await Run.find({}).lean();
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('awaiting_approval');

    // Repeated poll skips the same gmailMessageId cleanly
    const poll3 = await pollGmailOnce({ mode: 'mock', llmOptions: { llmMode: 'mock' } });
    expect(poll3.processed).toHaveLength(0);
    expect(await Run.countDocuments()).toBe(1);
  });

  it('does NOT start Gmail polling or Agenda unless SCHEDULER_ENABLED=true (default false)', async () => {
    const defaultCfg = parseEnv({ JWT_SECRET: 'placementpilot-vitest-only-jwt-secret-32chars' });
    expect(defaultCfg.SCHEDULER_ENABLED).toBe(false);

    const startupRes = await initializeServerRuntime({ envConfig: defaultCfg });
    expect(startupRes.schedulerStatus).toEqual({
      cronStarted: false,
      agendaStarted: false,
      schedulerEnabled: false
    });
    expect(getAgenda()).toBeNull();
    expect(isCronPollingActive()).toBe(false);
  });

  it('prevents duplicate cron polling loops when startBackgroundServices is called repeatedly', async () => {
    const start1 = await startBackgroundServices({
      schedulerEnabled: true,
      enablePolling: true,
      cronExpression: '*/5 * * * *',
      agendaOptions: { start: false }
    });
    const start2 = await startBackgroundServices({
      schedulerEnabled: true,
      enablePolling: true,
      cronExpression: '*/5 * * * *',
      agendaOptions: { start: false }
    });

    expect(start1.cronStarted).toBe(true);
    expect(start2.alreadyRunning).toBe(true);
  });

  it('skips registered students, targets non-registered students, requires approval before sending reminders, and prevents duplicates', async () => {
    const agenda = await initAgenda({ start: false });
    const circular = await Circular.create({
      ...cleanSample,
      gmailMessageId: 'reminder-circular-001',
      status: 'pending'
    });

    const pollRes = await pollGmailOnce({ mode: 'mock', llmOptions: { llmMode: 'mock' } });
    expect(pollRes.processed).toHaveLength(1);
    const runId = pollRes.processed[0].runId;

    // Complete initial approval first
    const initialApproval = await Approval.findOne({ runId, kind: 'initial' }).lean();
    await approveApproval({
      approvalId: String(initialApproval._id),
      actorChannel: 'dashboard',
      actorId: 'coordinator-ui',
      resumeOptions: { mode: 'mock', llmOptions: { llmMode: 'mock' } }
    });

    const completedRun = await Run.findById(runId);
    expect(completedRun.status).toBe('completed');
    const eligibleRollNos = completedRun.eligibilitySummary.eligibleRollNos;
    expect(eligibleRollNos).toHaveLength(6);

    // Simulate 2 out of 6 students updating status to "Registered" in the tracker sheet
    const trackerEntry = await MockOutbox.findOne({
      runId,
      tool: 'sheets.appendTrackerRows'
    }).lean();
    const updatedRows = trackerEntry.maskedPayload.rows.map((r, i) =>
      i < 2 ? { ...r, status: 'Registered' } : { ...r, status: 'Eligible' }
    );
    await MockOutbox.updateOne(
      { _id: trackerEntry._id },
      { $set: { 'maskedPayload.rows': updatedRows } }
    );

    // Poll auto-scheduled the deadline reminder once; attempting a duplicate schedule is blocked cleanly
    expect(completedRun.reminderJobId).toBe('deadline-2026-12-16');
    const schedDup = await scheduleDeadlineReminder({
      run: completedRun,
      deadlineIso: '2026-12-16T18:00:00+05:30',
      reminderKey: 'deadline-2026-12-16',
      agenda
    });
    expect(schedDup.scheduled).toBe(false);
    expect(schedDup.duplicate).toBe(true);

    // Execute reminder job processor
    const jobRes = await processDeadlineReminderJob({
      runId: String(runId),
      trackerTabName: completedRun.trackerTabName,
      company: 'Nimbus Cloud Systems',
      role: 'Software Engineer',
      deadlineIso: '2026-12-16T18:00:00+05:30',
      reminderKey: '24h-before'
    });

    expect(jobRes.ok).toBe(true);
    expect(jobRes.skippedRegisteredCount).toBe(2);
    expect(jobRes.pendingReminderCount).toBe(4);
    expect(jobRes.approval).toBeTruthy();

    // Reminder MUST NOT send email automatically before coordinator approval!
    expect(await MockOutbox.countDocuments({ runId, tool: 'gmail.sendEmail' })).toBe(1); // only initial send so far

    // Duplicate reminder execution skips cleanly without creating another Approval
    const dupJobRes = await processDeadlineReminderJob({
      runId: String(runId),
      trackerTabName: completedRun.trackerTabName,
      company: 'Nimbus Cloud Systems',
      role: 'Software Engineer',
      deadlineIso: '2026-12-16T18:00:00+05:30',
      reminderKey: '24h-before'
    });
    expect(dupJobRes.duplicateSkipped).toBe(true);

    // Approve reminder batch -> sends ONLY to the 4 non-registered students via gateway
    const remApproveRes = await approveApproval({
      approvalId: String(jobRes.approval._id),
      actorChannel: 'dashboard',
      actorId: 'coordinator-ui'
    });
    expect(remApproveRes.ok).toBe(true);
    expect(remApproveRes.approval.status).toBe('consumed');

    const emailOutbox = await MockOutbox.find({ runId, tool: 'gmail.sendEmail' })
      .sort({ timestamp: 1 })
      .lean();
    expect(emailOutbox).toHaveLength(2);
    expect(emailOutbox[1].maskedPayload.recipientCount).toBe(4);
  });

  it('recovers persisted Agenda reminder jobs after a simulated server restart', async () => {
    const agenda1 = await initAgenda({ processEvery: '100', start: true });
    const circular = await Circular.create({
      ...cleanSample,
      gmailMessageId: 'restart-job-circular-001',
      status: 'pending'
    });

    const run = await Run.create({
      circularId: circular._id,
      status: 'completed',
      mode: 'mock',
      trackerTabName: 'NimbusCloudSystems-2027',
      extractedRules: {
        company: 'Nimbus Cloud Systems',
        role: 'Software Engineer',
        registrationDeadline: '2026-12-16T18:00:00+05:30'
      },
      eligibilitySummary: {
        totalStudents: 60,
        eligibleCount: 6,
        eligibleRollNos: (await Student.find({ branch: 'CSE', batch: 2027 }).limit(3).lean()).map(
          (s) => s.rollNo
        )
      }
    });

    await scheduleDeadlineReminder({
      run,
      deadlineIso: '2026-12-16T18:00:00+05:30',
      scheduleAtOverride: new Date(Date.now() + 250),
      reminderKey: 'restart-recovery',
      agenda: agenda1
    });

    // Simulate shutdown before job runs
    await stopAgenda();
    const persistedJobs = await mongoose.connection.db
      .collection('agendaJobs')
      .find({ name: 'send-deadline-reminder' })
      .toArray();
    expect(persistedJobs).toHaveLength(1);

    // Restart Agenda on a fresh instance and verify the persisted job executes
    await initAgenda({ processEvery: '100', start: true });

    let reminderApproval = null;
    for (let i = 0; i < 30; i++) {
      reminderApproval = await Approval.findOne({ runId: run._id, kind: 'reminder' }).lean();
      if (reminderApproval) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    expect(reminderApproval).not.toBeNull();
    expect(reminderApproval.summary.eligibleCount).toBe(3);
  });

  it('handles temporary API rate limits safely with bounded retries during Gmail polling', async () => {
    const origMockHandler = toolRegistry['gmail.listNewCirculars'].mockHandler;
    let attempts = 0;

    toolRegistry['gmail.listNewCirculars'].mockHandler = async (args, ctx) => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('429 Too Many Requests');
        err.status = 429;
        throw err;
      }
      return origMockHandler(args, ctx);
    };

    try {
      const res = await pollGmailOnce({
        mode: 'mock',
        listRetryDelayMs: 10
      });
      expect(res.ok).toBe(true);
      expect(attempts).toBe(2);
    } finally {
      toolRegistry['gmail.listNewCirculars'].mockHandler = mockGmail.listNewCirculars;
    }
  });
});
