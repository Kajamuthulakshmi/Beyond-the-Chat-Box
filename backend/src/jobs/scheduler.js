import mongoose from 'mongoose';
import cron from 'node-cron';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { executeCircularRun } from '../agent/loop.js';
import { sleepAbortable } from '../integrations/httpRetry.js';
import { Circular, Run } from '../models/index.js';
import { executeTool } from '../tools/gateway.js';
import { getAgenda, initAgenda, scheduleDeadlineReminder, stopAgenda } from './agenda.js';
import { startTelegramPolling, stopTelegramPolling } from '../integrations/telegramBot.js';

let activePollTask = null;
let pollInFlight = false;

function parseCsvList(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Filter incoming emails against permitted senders and placement subject keywords
 * so unrelated mail is never ingested into placement runs.
 */
export function isPermittedCircularMessage(
  msg,
  {
    allowedSenders = parseCsvList(env.ALLOWED_CIRCULAR_SENDERS),
    subjectKeywords = parseCsvList(env.ALLOWED_CIRCULAR_SUBJECT_KEYWORDS)
  } = {}
) {
  const sender = String(msg?.sender || '').toLowerCase();
  const subject = String(msg?.subject || '').toLowerCase();

  if (allowedSenders.length > 0) {
    const senderMatch = allowedSenders.some((allowed) => sender.includes(allowed));
    if (!senderMatch) {
      return { permitted: false, reason: 'sender_not_permitted' };
    }
  }

  if (subjectKeywords.length > 0) {
    const keywordMatch = subjectKeywords.some((kw) => subject.includes(kw));
    if (!keywordMatch) {
      return { permitted: false, reason: 'subject_keyword_mismatch' };
    }
  }

  return { permitted: true };
}

/**
 * Atomically claim or insert a Circular by gmailMessageId so concurrent pollers
 * never process the same Gmail message twice.
 */
async function claimOrInsertCircular({ messageMeta, fullMessage }) {
  const gmailMessageId = String(messageMeta.gmailMessageId || '').trim();
  if (!gmailMessageId) {
    return { claimed: false, reason: 'missing_gmail_message_id' };
  }

  const now = new Date();
  const existing = await Circular.findOne({ gmailMessageId }).lean();

  if (!existing) {
    try {
      const created = await Circular.create({
        gmailMessageId,
        subject: fullMessage.subject || messageMeta.subject || 'Placement Circular',
        sender: fullMessage.sender || messageMeta.sender || 'unknown@example.com',
        receivedAt: fullMessage.receivedAt ? new Date(fullMessage.receivedAt) : new Date(),
        rawText: fullMessage.rawText || '',
        pdfText: fullMessage.pdfText || '',
        attachmentNames: fullMessage.attachmentNames || [],
        status: 'pending',
        pollerClaimedAt: now
      });
      return { claimed: true, circular: created };
    } catch (err) {
      // Unique index violation (11000) guarantees concurrent pollers skip cleanly
      if (err?.code === 11000) {
        return { claimed: false, duplicate: true, reason: 'duplicate_gmail_message_id' };
      }
      throw err;
    }
  }

  // If the circular was already processed or already has a Run, always skip it
  if (existing.status !== 'pending') {
    return { claimed: false, duplicate: true, reason: 'already_processed' };
  }
  const existingRun = await Run.findOne({ circularId: existing._id }).select('_id').lean();
  if (existingRun) {
    return { claimed: false, duplicate: true, reason: 'run_already_exists' };
  }

  // Atomically claim a pre-existing pending Circular
  const claimedDoc = await Circular.findOneAndUpdate(
    {
      _id: existing._id,
      status: 'pending',
      $or: [{ pollerClaimedAt: null }, { pollerClaimedAt: { $exists: false } }]
    },
    { $set: { pollerClaimedAt: now } },
    { new: true }
  );

  if (!claimedDoc) {
    return { claimed: false, duplicate: true, reason: 'concurrent_claim_lost' };
  }

  return { claimed: true, circular: claimedDoc };
}

/**
 * Run one Gmail polling cycle:
 * 1. Lists candidate emails strictly via executeTool('gmail.listNewCirculars').
 * 2. Skips duplicates via atomic DB index/claim (never relying only on in-memory Set).
 * 3. Fetches full email/PDF body via executeTool('gmail.getMessage').
 * 4. Filters sender/subject, launches agent loop, and schedules deadline reminder if applicable.
 */
export async function pollGmailOnce({
  mode = env.TOOL_MODE,
  limit = 10,
  allowedSenders,
  subjectKeywords,
  gatewayOptions = {},
  llmOptions = {},
  maxListAttempts = 3,
  listRetryDelayMs = 200
} = {}) {
  const pollRunId = new mongoose.Types.ObjectId();
  const resolvedGateway = { toolMode: mode, ...gatewayOptions };

  // Bounded retry on transient Gmail API list errors / 429 rate limits
  let listRes = null;
  for (let attempt = 1; attempt <= maxListAttempts; attempt++) {
    listRes = await executeTool({
      runId: pollRunId,
      stepId: `poll-list-${attempt}`,
      toolName: 'gmail.listNewCirculars',
      args: { limit },
      actor: 'gmail-poller',
      ...resolvedGateway
    });

    if (listRes.ok) break;
    const retryable = ['RATE_LIMITED', 'TIMEOUT', 'EXTERNAL_API_ERROR'].includes(listRes.error?.code);
    if (!retryable || attempt >= maxListAttempts) {
      logger.warn(
        { errorCode: listRes.error?.code, message: listRes.error?.message },
        'Gmail poll listNewCirculars failed'
      );
      return { ok: false, error: listRes.error, processed: [], skipped: [] };
    }
    await sleepAbortable(listRetryDelayMs * Math.pow(2, attempt - 1), null);
  }

  const candidates = listRes?.data?.circulars || [];
  const processed = [];
  const skipped = [];

  for (const candidate of candidates) {
    const gmailMessageId = String(candidate.gmailMessageId || '').trim();
    if (!gmailMessageId) continue;

    // Fast duplicate pre-check (atomic DB lock/unique index enforces safety below)
    const preExisting = await Circular.findOne({ gmailMessageId }).select('status pollerClaimedAt').lean();
    if (preExisting && (preExisting.status !== 'pending' || preExisting.pollerClaimedAt)) {
      const existingRun = await Run.findOne({ circularId: preExisting._id }).select('_id').lean();
      if (existingRun || preExisting.status !== 'pending' || preExisting.pollerClaimedAt) {
        skipped.push({ gmailMessageId, reason: 'duplicate_gmail_message_id' });
        continue;
      }
    }

    const filterCheck = isPermittedCircularMessage(candidate, { allowedSenders, subjectKeywords });
    if (!filterCheck.permitted) {
      skipped.push({ gmailMessageId, reason: filterCheck.reason });
      continue;
    }

    // Fetch full message body & PDF text strictly through gateway
    const msgRes = await executeTool({
      runId: pollRunId,
      stepId: `poll-get-${gmailMessageId}`,
      toolName: 'gmail.getMessage',
      args: { gmailMessageId },
      actor: 'gmail-poller',
      ...resolvedGateway
    });

    if (!msgRes.ok) {
      skipped.push({ gmailMessageId, reason: msgRes.error?.code || 'get_message_failed' });
      continue;
    }

    const fullMsg = msgRes.data || {};
    const postFilterCheck = isPermittedCircularMessage(fullMsg, { allowedSenders, subjectKeywords });
    if (!postFilterCheck.permitted) {
      skipped.push({ gmailMessageId, reason: postFilterCheck.reason });
      continue;
    }

    const claim = await claimOrInsertCircular({
      messageMeta: candidate,
      fullMessage: fullMsg
    });

    if (!claim.claimed) {
      skipped.push({ gmailMessageId, reason: claim.reason || 'duplicate_gmail_message_id' });
      continue;
    }

    const runResult = await executeCircularRun({
      circularId: claim.circular._id,
      mode,
      llmOptions,
      gatewayOptions: resolvedGateway
    });

    // Automatically schedule deadline reminder job when run is created with deadline
    if (runResult.run?.extractedRules?.registrationDeadline && getAgenda()) {
      await scheduleDeadlineReminder({
        run: runResult.run,
        deadlineIso: runResult.run.extractedRules.registrationDeadline
      });
    }

    processed.push({
      gmailMessageId,
      circularId: String(claim.circular._id),
      runId: runResult.run?._id ? String(runResult.run._id) : null,
      status: runResult.status
    });
  }

  return { ok: true, processed, skipped };
}

export function isCronPollingActive() {
  return Boolean(activePollTask);
}

/**
 * Start background services (Agenda persistent reminders, node-cron Gmail poller,
 * and optional Telegram polling). Requires SCHEDULER_ENABLED=true (default false)
 * and prevents duplicate polling loops on restart.
 */
export async function startBackgroundServices({
  schedulerEnabled = env.SCHEDULER_ENABLED,
  enablePolling = schedulerEnabled,
  cronExpression = env.GMAIL_POLL_CRON,
  startAgendaRunner = schedulerEnabled,
  agendaOptions = {},
  pollOptions = {}
} = {}) {
  if (!schedulerEnabled) {
    logger.info('Background scheduler disabled (SCHEDULER_ENABLED=false); Agenda and Gmail poller not started');
    return { cronStarted: false, agendaStarted: false, schedulerEnabled: false };
  }

  if (startAgendaRunner) {
    await initAgenda(agendaOptions);
  }

  startTelegramPolling();

  if (!enablePolling) {
    logger.info('Gmail background cron polling disabled');
    return { cronStarted: false, agendaStarted: startAgendaRunner, schedulerEnabled: true };
  }

  // Singleton guard: never spawn duplicate cron loops
  if (activePollTask) {
    return { cronStarted: true, alreadyRunning: true, agendaStarted: startAgendaRunner, schedulerEnabled: true };
  }

  if (!cron.validate(cronExpression)) {
    throw new Error(`Invalid GMAIL_POLL_CRON expression: ${cronExpression}`);
  }

  activePollTask = cron.schedule(
    cronExpression,
    async () => {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        await pollGmailOnce(pollOptions);
      } catch (err) {
        logger.error({ errMessage: err.message }, 'Gmail cron poll iteration failed');
      } finally {
        pollInFlight = false;
      }
    },
    { noOverlap: true, name: 'placementpilot-gmail-poll' }
  );

  logger.info({ cronExpression }, 'Gmail background cron polling started');
  return { cronStarted: true, agendaStarted: startAgendaRunner, schedulerEnabled: true };
}

export async function stopBackgroundServices() {
  if (activePollTask) {
    activePollTask.destroy();
    activePollTask = null;
  }
  stopTelegramPolling();
  await stopAgenda();
}
