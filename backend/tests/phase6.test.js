import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { assertTestDatabase, connectDB, disconnectDB } from '../src/config/db.js';
import {
  Approval,
  AuditEvent,
  Circular,
  MockOutbox,
  Run,
  Student,
  ToolExecution,
  User
} from '../src/models/index.js';
import { executeCircularRun } from '../src/agent/loop.js';
import { handleTelegramUpdate } from '../src/integrations/telegramBot.js';
import { approveApproval } from '../src/services/approvalService.js';
import { generateSyntheticStudents, getSampleCirculars } from '../src/scripts/sampleData.js';
import { createAndLoginUser } from './helpers/authHelper.js';

let mongoServer;
let server;
let baseUrl;
let cleanCircular;
let authCookie = '';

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
    User.deleteMany({})
  ]);
}

async function apiFetch(pathname, options = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(authCookie ? { Cookie: authCookie } : {}),
      ...(options.headers || {})
    }
  });
  const json = await res.json();
  return { status: res.status, json };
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

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

beforeEach(async () => {
  await cleanCollections();
  await Student.insertMany(generateSyntheticStudents('pilot.test@example.com'));
  const cleanSample = getSampleCirculars().find((s) => s.gmailMessageId === 'sample-clean-01-nimbus');
  cleanCircular = await Circular.create({ ...cleanSample, isSample: true, status: 'pending' });
  const auth = await createAndLoginUser({
    baseUrl,
    email: 'coord.phase6@example.com',
    name: 'Phase 6 Coordinator'
  });
  authCookie = auth.cookie;
});

afterAll(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (mongoose.connection.readyState === 1) {
    await cleanCollections();
  }
  await disconnectDB();
  if (mongoServer) {
    await mongoServer.stop();
  }
});

describe('Phase 6: Human Approval Flow (REST API + Telegram Callbacks)', () => {
  it('pauses run with safe summary, generates Telegram notification, lists via REST, and resumes on REST approve', async () => {
    const startRes = await executeCircularRun({
      circularId: cleanCircular._id,
      mode: 'mock',
      llmOptions: { llmMode: 'mock' }
    });
    expect(startRes.status).toBe('awaiting_approval');

    const tgOutbox = await MockOutbox.find({
      runId: startRes.run._id,
      tool: 'telegram.notifyCoordinator'
    }).lean();
    expect(tgOutbox).toHaveLength(1);
    expect(tgOutbox[0].maskedPayload.message).toContain('Nimbus Cloud Systems');
    expect(tgOutbox[0].maskedPayload.message).toContain('Eligible Students: 6');

    const listRes = await apiFetch('/api/approvals?status=pending');
    expect(listRes.status).toBe(200);
    expect(listRes.json.approvals).toHaveLength(1);
    const approvalId = listRes.json.approvals[0]._id;

    const detailRes = await apiFetch(`/api/approvals/${approvalId}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.json.approval.summary).toMatchObject({
      companyName: 'Nimbus Cloud Systems',
      role: 'Software Engineer',
      eligibleCount: 6,
      trackerTabName: 'NimbusCloudSystems-2027'
    });
    // Safe summary must never expose raw student emails
    expect(JSON.stringify(detailRes.json)).not.toMatch(/pilot\.test\+/i);

    const approveRes = await apiFetch(`/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      body: JSON.stringify({
        runId: String(startRes.run._id),
        stepId: detailRes.json.approval.stepId,
        actorId: 'coordinator-ui'
      })
    });
    expect(approveRes.status).toBe(200);
    expect(approveRes.json.ok).toBe(true);
    expect(approveRes.json.approval.status).toBe('consumed');

    const finishedRun = await Run.findById(startRes.run._id).lean();
    expect(finishedRun.status).toBe('completed');
    expect(await MockOutbox.countDocuments({ runId: startRes.run._id, tool: 'gmail.sendEmail' })).toBe(1);

    // Reusing the consumed approval is rejected
    const reuseRes = await apiFetch(`/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      body: JSON.stringify({ actorId: 'coordinator-ui' })
    });
    expect(reuseRes.status).toBe(409);
    expect(reuseRes.json.error.code).toBe('APPROVAL_ALREADY_USED');
  });

  it('edits message with preview diff without sending until confirmed, then sends edited content on approve', async () => {
    const startRes = await executeCircularRun({
      circularId: cleanCircular._id,
      mode: 'mock',
      llmOptions: { llmMode: 'mock' }
    });
    const approvalId = String(startRes.approval._id);

    const editRes = await apiFetch(`/api/approvals/${approvalId}/edit`, {
      method: 'POST',
      body: JSON.stringify({
        subject: '[UPDATED] NimbusTech Drive - Apply Today',
        bodyTemplate: 'Hello {{name}} ({{rollNo}}), updated instructions: apply before 6 PM IST.',
        actorId: 'coordinator-ui'
      })
    });

    expect(editRes.status).toBe(200);
    expect(editRes.json.requiresConfirmation).toBe(true);
    expect(editRes.json.askRememberMemory).toBe(true);
    expect(editRes.json.rememberPrompt).toBe('Remember this for future circulars?');
    expect(editRes.json.approval.status).toBe('pending');
    expect(editRes.json.approval.preview.hasEdits).toBe(true);
    expect(editRes.json.approval.preview.changedFields).toEqual(['subject', 'bodyTemplate']);

    // Nothing sent yet before confirmation!
    expect(await MockOutbox.countDocuments({ runId: startRes.run._id, tool: 'gmail.sendEmail' })).toBe(0);

    // Confirm approve now
    const confirmRes = await apiFetch(`/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      body: JSON.stringify({ actorId: 'coordinator-ui' })
    });
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.json.approval.status).toBe('consumed');

    const sentOutbox = await MockOutbox.find({ runId: startRes.run._id, tool: 'gmail.sendEmail' }).lean();
    expect(sentOutbox).toHaveLength(1);
    expect(sentOutbox[0].maskedPayload.subject).toBe('[UPDATED] NimbusTech Drive - Apply Today');

    const editAudit = await AuditEvent.findOne({ runId: startRes.run._id, event: 'approval_edited' }).lean();
    expect(editAudit).not.toBeNull();
    expect(editAudit.maskedArgs.before.subject).not.toBe(editAudit.maskedArgs.after.subject);
  });

  it('rejects pending approval cleanly, marks run cancelled, and records audit event', async () => {
    const startRes = await executeCircularRun({
      circularId: cleanCircular._id,
      mode: 'mock',
      llmOptions: { llmMode: 'mock' }
    });
    const approvalId = String(startRes.approval._id);

    const rejectRes = await apiFetch(`/api/approvals/${approvalId}/reject`, {
      method: 'POST',
      body: JSON.stringify({
        reason: 'Package details changed by company HR',
        actorId: 'coordinator-ui'
      })
    });

    expect(rejectRes.status).toBe(200);
    expect(rejectRes.json.approval.status).toBe('rejected');

    const cancelledRun = await Run.findById(startRes.run._id).lean();
    expect(cancelledRun.status).toBe('cancelled');
    expect(await MockOutbox.countDocuments({ runId: startRes.run._id, tool: 'gmail.sendEmail' })).toBe(0);

    const rejectAudit = await AuditEvent.findOne({ runId: startRes.run._id, event: 'approval_rejected' }).lean();
    expect(rejectAudit).not.toBeNull();
    expect(rejectAudit.maskedResult.reason).toContain('Package details changed');
  });

  it('rejects expired approvals cleanly and blocks reuse', async () => {
    const startRes = await executeCircularRun({
      circularId: cleanCircular._id,
      mode: 'mock',
      llmOptions: { llmMode: 'mock' }
    });
    const approvalId = String(startRes.approval._id);

    // Expire approval in DB
    await Approval.updateOne(
      { _id: approvalId },
      { $set: { expiresAt: new Date(Date.now() - 60000) } }
    );

    const expiredRes = await approveApproval({
      approvalId,
      actorChannel: 'dashboard',
      actorId: 'coordinator-ui'
    });

    expect(expiredRes.ok).toBe(false);
    expect(expiredRes.statusCode).toBe(410);
    expect(expiredRes.error.code).toBe('APPROVAL_EXPIRED');

    const reloaded = await Approval.findById(approvalId).lean();
    expect(reloaded.status).toBe('invalidated');
    expect(await MockOutbox.countDocuments({ runId: startRes.run._id, tool: 'gmail.sendEmail' })).toBe(0);

    const expiredAudit = await AuditEvent.findOne({ runId: startRes.run._id, event: 'approval_expired' }).lean();
    expect(expiredAudit).not.toBeNull();
  });

  it('authenticates Telegram callbacks strictly and deduplicates duplicate/concurrent callback_query IDs', async () => {
    const startRes = await executeCircularRun({
      circularId: cleanCircular._id,
      mode: 'mock',
      llmOptions: { llmMode: 'mock' }
    });
    const approvalId = String(startRes.approval._id);
    const coordinatorChatId = '777888999';

    await Approval.updateOne(
      { _id: approvalId },
      { $set: { authorizedCoordinatorChatId: coordinatorChatId } }
    );

    // 1. Unauthorized Telegram user rejected
    const unauthRes = await handleTelegramUpdate(
      {
        update_id: 1,
        callback_query: {
          id: 'cb-attacker-1',
          from: { id: 111222333 },
          message: { chat: { id: 111222333 } },
          data: `approve:${approvalId}`
        }
      },
      { authorizedCoordinatorChatId: coordinatorChatId, telegramMode: 'mock' }
    );
    expect(unauthRes.ok).toBe(false);
    expect(unauthRes.error.code).toBe('UNAUTHORIZED_COORDINATOR');
    expect(await MockOutbox.countDocuments({ runId: startRes.run._id, tool: 'gmail.sendEmail' })).toBe(0);

    const blockedAudit = await AuditEvent.findOne({
      runId: startRes.run._id,
      event: 'approval_blocked'
    }).lean();
    expect(blockedAudit).not.toBeNull();

    // 2. Concurrent / duplicate authorized Telegram callbacks execute ONLY ONCE
    const authorizedUpdate = {
      update_id: 2,
      callback_query: {
        id: 'cb-coord-same-id',
        from: { id: Number(coordinatorChatId) },
        message: { chat: { id: Number(coordinatorChatId) } },
        data: `approve:${approvalId}`
      }
    };

    const [tgRes1, tgRes2] = await Promise.all([
      handleTelegramUpdate(authorizedUpdate, {
        authorizedCoordinatorChatId: coordinatorChatId,
        telegramMode: 'mock',
        resumeOptions: { mode: 'mock', llmOptions: { llmMode: 'mock' } }
      }),
      handleTelegramUpdate(authorizedUpdate, {
        authorizedCoordinatorChatId: coordinatorChatId,
        telegramMode: 'mock',
        resumeOptions: { mode: 'mock', llmOptions: { llmMode: 'mock' } }
      })
    ]);

    expect(tgRes1.ok).toBe(true);
    expect(tgRes2.ok).toBe(true);
    expect([tgRes1.duplicateCallback, tgRes2.duplicateCallback].filter(Boolean)).toHaveLength(1);
    expect(await MockOutbox.countDocuments({ runId: startRes.run._id, tool: 'gmail.sendEmail' })).toBe(1);

    // Verify webhook endpoint also enforces authorization cleanly
    const webhookRes = await apiFetch('/api/telegram/webhook', {
      method: 'POST',
      body: JSON.stringify({
        update_id: 3,
        callback_query: {
          id: 'cb-webhook-unauth',
          from: { id: 99999 },
          message: { chat: { id: 99999 } },
          data: `reject:${approvalId}`
        }
      })
    });
    expect(webhookRes.status).toBe(403);
    expect(webhookRes.json.error.code).toBe('UNAUTHORIZED_COORDINATOR');
  });
});
