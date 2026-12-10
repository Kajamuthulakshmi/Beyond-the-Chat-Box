import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { connectDB, disconnectDB } from '../config/db.js';
import { Approval, Circular, Run } from '../models/index.js';
import { isEmailAllowedByPattern } from '../services/allowlistPattern.js';
import { computeApprovalPayloadHash } from '../services/payloadHash.js';
import { maskPii, maskPiiString } from '../services/piiMasker.js';
import { executeTool } from '../tools/gateway.js';
import { readStudents as readLiveMasterStudents } from '../tools/live/sheets.js';

async function createCheckRun() {
  let circular = await Circular.findOne({ isSample: true }).lean();
  if (!circular) {
    circular = await Circular.create({
      gmailMessageId: `check-circular-${Date.now()}`,
      subject: 'Integration Check Circular',
      sender: 'system@placementpilot.local',
      rawText: 'Integration check run',
      status: 'pending'
    });
  }
  return Run.create({
    circularId: circular._id,
    status: 'executing',
    mode: 'live'
  });
}

/**
 * Execute the live-send verification check through executeTool.
 * Exported for isolated unit testing of both allowlisted send and --expect-block demo mode.
 */
export async function runSendCheck({
  runId,
  stepId = `check-send-${Date.now()}`,
  expectBlock = false,
  liveSendAllowedPattern = env.LIVE_SEND_ALLOWED_PATTERN,
  readMasterStudents = readLiveMasterStudents,
  executeToolFn = executeTool,
  log = console.log
} = {}) {
  let recipient;

  if (expectBlock) {
    recipient = {
      rollNo: '99BLK001',
      name: 'Blocked Demo Recipient',
      email: 'blocked-demo@not-allowlisted.example.com'
    };
  } else {
    const { students } = await readMasterStudents({});
    const matched = students.find((s) =>
      isEmailAllowedByPattern(s.email, liveSendAllowedPattern)
    );
    if (!matched) {
      throw new Error(
        `No valid student in Google master sheet matches LIVE_SEND_ALLOWED_PATTERN (${liveSendAllowedPattern}).`
      );
    }
    recipient = {
      rollNo: matched.rollNo,
      name: matched.name,
      email: matched.email
    };
  }

  const recipients = [recipient];
  const subject = 'PlacementPilot live send test';
  const bodyTemplate = 'Hello {{name}}, this is a PlacementPilot live send test.';

  const payloadHash = computeApprovalPayloadHash({
    runId,
    stepId,
    toolName: 'gmail.sendEmail',
    subject,
    bodyTemplate,
    recipients
  });

  await Approval.create({
    runId,
    stepId,
    kind: 'initial',
    toolName: 'gmail.sendEmail',
    status: 'approved',
    originalPayload: { subject, bodyTemplate, recipients },
    originalPayloadHash: payloadHash,
    approvedPayloadHash: payloadHash,
    authorizedCoordinatorChatId: env.TELEGRAM_COORDINATOR_CHAT_ID || 'cli-check',
    decisionBy: 'dashboard',
    decisionActorId: 'check:send',
    decidedAt: new Date()
  });

  const res = await executeToolFn({
    runId,
    stepId,
    toolName: 'gmail.sendEmail',
    args: { subject, bodyTemplate, recipients },
    actor: 'check:send',
    toolMode: 'live',
    liveSendAllowedPattern
  });

  const maskedRecipient = maskPiiString(recipient.email);
  const code = res.ok ? 'OK' : res.error.code;
  const sentCount = res.ok ? res.data.sentCount : (res.data?.sentCount ?? 0);

  log(
    JSON.stringify({
      recipient: maskedRecipient,
      code,
      sentCount
    })
  );

  if (expectBlock) {
    if (res.ok || res.error?.code !== 'RECIPIENT_NOT_ALLOWED') {
      throw new Error(`Expected RECIPIENT_NOT_ALLOWED, got ${code}`);
    }
    return { recipient: maskedRecipient, code, sentCount };
  }

  if (!res.ok) {
    throw new Error(`${res.error.code}: ${res.error.message}`);
  }

  return { recipient: maskedRecipient, code, sentCount };
}

async function runCheck(target, argv = process.argv.slice(3)) {
  if (target === 'telegram' && env.TELEGRAM_MODE === 'mock') {
    console.log(
      'Telegram is in mock mode (TELEGRAM_MODE=mock). Skipping live Telegram check. Set TELEGRAM_MODE=live, TELEGRAM_BOT_TOKEN, and TELEGRAM_COORDINATOR_CHAT_ID in backend/.env when ready.'
    );
    return;
  }

  await connectDB(env.MONGODB_URI, { dbName: env.MONGODB_DB_NAME });

  try {
    const run = await createCheckRun();
    const stepId = `check-${target}-${Date.now()}`;

    if (target === 'gmail') {
      const res = await executeTool({
        runId: run._id,
        stepId,
        toolName: 'gmail.listNewCirculars',
        args: { limit: 5 },
        actor: 'check:gmail',
        toolMode: 'live'
      });
      if (!res.ok) throw new Error(`${res.error.code}: ${res.error.message}`);
      console.log(`Found ${res.data.count} matching unseen circular(s):`);
      for (const c of res.data.circulars) {
        console.log(`- ${c.subject}`);
      }
      return;
    }

    if (target === 'sheets') {
      const res = await executeTool({
        runId: run._id,
        stepId,
        toolName: 'sheets.readStudents',
        args: {},
        actor: 'check:sheets',
        toolMode: 'live'
      });
      if (!res.ok) throw new Error(`${res.error.code}: ${res.error.message}`);
      console.log(
        `Students read: ${res.data.count}, invalidRows: ${res.data.invalidRows?.length ?? 0}`
      );
      console.log('Sample (masked):', JSON.stringify(maskPii(res.data.students.slice(0, 2)), null, 2));
      return;
    }

    if (target === 'calendar') {
      const start = new Date(Date.now() + 3600 * 1000);
      const end = new Date(start.getTime() + 3600 * 1000);
      const res = await executeTool({
        runId: run._id,
        stepId,
        toolName: 'calendar.createEvent',
        args: {
          title: 'PlacementPilot test',
          startIso: start.toISOString(),
          endIso: end.toISOString(),
          description: 'PlacementPilot live Calendar verification event'
        },
        actor: 'check:calendar',
        toolMode: 'live'
      });
      if (!res.ok) throw new Error(`${res.error.code}: ${res.error.message}`);
      console.log(`Calendar event created: ${res.data.eventLink}`);
      return;
    }

    if (target === 'telegram') {
      const res = await executeTool({
        runId: run._id,
        stepId,
        toolName: 'telegram.notifyCoordinator',
        args: { message: 'PlacementPilot connected ✅', severity: 'info' },
        actor: 'check:telegram',
        toolMode: 'live',
        telegramMode: env.TELEGRAM_MODE
      });
      if (!res.ok) throw new Error(`${res.error.code}: ${res.error.message}`);
      console.log('Telegram notification sent:', JSON.stringify(maskPii(res.data)));
      return;
    }

    if (target === 'send') {
      const expectBlock = argv.includes('--expect-block');
      await runSendCheck({
        runId: run._id,
        stepId,
        expectBlock
      });
      return;
    }

    throw new Error(`Unknown check target "${target}". Use: gmail | sheets | calendar | telegram | send`);
  } finally {
    if (mongoose.connection.readyState === 1) {
      await disconnectDB();
    }
  }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const target = process.argv[2];
  runCheck(target)
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(`check:${target || 'unknown'} failed:`, err.message);
      process.exit(1);
    });
}
