import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
import { seedCollections } from '../src/scripts/seed.js';
import { computeApprovalPayloadHash } from '../src/services/payloadHash.js';
import { executeTool } from '../src/tools/gateway.js';
import { toolRegistry } from '../src/tools/registry.js';
import { formatAuditTimeline } from '../src/scripts/auditShow.js';
import { getRunAuditTimeline } from '../src/services/audit.js';

let mongoServer;
let seededStudents = [];
let sampleCircular = null;

async function cleanRunScopedData() {
  assertTestDatabase(mongoose.connection.name);
  await Promise.all([
    Run.deleteMany({}),
    Approval.deleteMany({}),
    AuditEvent.deleteMany({}),
    ToolExecution.deleteMany({}),
    MockOutbox.deleteMany({})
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

  assertTestDatabase(mongoose.connection.name);
  await Promise.all([
    cleanRunScopedData(),
    Student.deleteMany({}),
    Circular.deleteMany({})
  ]);

  await seedCollections({ seedEmailBase: 'pilot.test@example.com' });
  seededStudents = await Student.find().sort({ rollNo: 1 }).lean();
  sampleCircular = await Circular.findOne({ isSample: true }).lean();
});

beforeEach(async () => {
  await cleanRunScopedData();
});

afterAll(async () => {
  if (mongoose.connection.readyState === 1) {
    assertTestDatabase(mongoose.connection.name);
    await Promise.all([
      cleanRunScopedData(),
      Student.deleteMany({}),
      Circular.deleteMany({})
    ]);
  }
  await disconnectDB();
  if (mongoServer) {
    await mongoServer.stop();
  }
});

async function createTestRun() {
  return Run.create({
    circularId: sampleCircular._id,
    status: 'executing',
    mode: 'mock'
  });
}

async function createApprovedRecord({ runId, stepId, toolName = 'gmail.sendEmail', subject, bodyTemplate, recipients }) {
  const payloadHash = computeApprovalPayloadHash({
    runId,
    stepId,
    toolName,
    subject,
    bodyTemplate,
    recipients
  });

  return Approval.create({
    runId,
    stepId: String(stepId),
    kind: 'initial',
    toolName,
    status: 'approved',
    originalPayload: { subject, bodyTemplate, recipients },
    originalPayloadHash: payloadHash,
    approvedPayloadHash: payloadHash,
    authorizedCoordinatorChatId: '123456',
    decisionBy: 'telegram',
    decisionActorId: '123456',
    decidedAt: new Date()
  });
}

describe('Phase 2: Tool Registry, Gateway Checkpoint, and Audit Logging', () => {
  it('executes a valid read tool and records started + succeeded audit events', async () => {
    const run = await createTestRun();

    const res = await executeTool({
      runId: run._id,
      stepId: 'step-1',
      toolName: 'sheets.readStudents',
      args: { batch: 2027 },
      actor: 'planner'
    });

    expect(res.ok).toBe(true);
    expect(res.data.count).toBe(50);

    const events = await AuditEvent.find({ runId: run._id }).sort({ timestamp: 1 }).lean();
    expect(events).toHaveLength(2);
    expect(events[0].event).toBe('tool_call_started');
    expect(events[1].event).toBe('tool_call_succeeded');
    expect(events[1].toolName).toBe('sheets.readStudents');
    expect(events[1].durationMs).toBeGreaterThanOrEqual(0);
  });

  it('blocks unknown tools with TOOL_NOT_FOUND and logs blocked event', async () => {
    const run = await createTestRun();

    const res = await executeTool({
      runId: run._id,
      stepId: 'step-unknown',
      toolName: 'shell.exec',
      args: { cmd: 'rm -rf /' },
      actor: 'agent'
    });

    expect(res).toEqual({
      ok: false,
      error: {
        code: 'TOOL_NOT_FOUND',
        message: 'Unknown tool "shell.exec"'
      }
    });

    const events = await AuditEvent.find({ runId: run._id }).lean();
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe('tool_call_blocked');
    expect(events[0].errorCode).toBe('TOOL_NOT_FOUND');
  });

  it('rejects invalid args with VALIDATION_FAILED including field name', async () => {
    const run = await createTestRun();

    const res = await executeTool({
      runId: run._id,
      stepId: 'step-invalid',
      toolName: 'gmail.listNewCirculars',
      args: { limit: -5 },
      actor: 'agent'
    });

    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('VALIDATION_FAILED');
    expect(res.error.message).toContain('limit');
  });

  it('rejects telegram.notifyCoordinator if chatId field is passed (strict schema)', async () => {
    const run = await createTestRun();

    const res = await executeTool({
      runId: run._id,
      stepId: 'step-tg-bad',
      toolName: 'telegram.notifyCoordinator',
      args: { message: 'Approval needed', chatId: '99999999' },
      actor: 'agent'
    });

    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('VALIDATION_FAILED');
    expect(res.error.message).toContain('chatId');

    const outbox = await MockOutbox.find({ runId: run._id }).lean();
    expect(outbox).toHaveLength(0);
  });

  it('blocks gmail.sendEmail without approval with APPROVAL_REQUIRED and empty MockOutbox', async () => {
    const run = await createTestRun();
    const s = seededStudents[0];

    const res = await executeTool({
      runId: run._id,
      stepId: 'step-send',
      toolName: 'gmail.sendEmail',
      args: {
        subject: 'Drive Invite',
        bodyTemplate: 'Hello {{name}}',
        recipients: [{ rollNo: s.rollNo, name: s.name, email: s.email }]
      },
      actor: 'agent'
    });

    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('APPROVAL_REQUIRED');

    const outbox = await MockOutbox.find({ runId: run._id }).lean();
    expect(outbox).toHaveLength(0);
  });

  it('executes gmail.sendEmail once with approval and rejects second reuse of the approval', async () => {
    const run = await createTestRun();
    const s = seededStudents[0];
    const recipients = [{ rollNo: s.rollNo, name: s.name, email: s.email }];

    const approval = await createApprovedRecord({
      runId: run._id,
      stepId: 'step-send-1',
      subject: 'Nimbus Drive 2026',
      bodyTemplate: 'Hi {{name}}, apply now.',
      recipients
    });

    const first = await executeTool({
      runId: run._id,
      stepId: 'step-send-1',
      toolName: 'gmail.sendEmail',
      args: {
        subject: 'Nimbus Drive 2026',
        bodyTemplate: 'Hi {{name}}, apply now.',
        recipients
      },
      actor: 'worker-1'
    });

    expect(first.ok).toBe(true);
    expect(first.data.sentCount).toBe(1);

    const updatedApproval = await Approval.findById(approval._id).lean();
    expect(updatedApproval.status).toBe('consumed');

    // Attempt to reuse the same approval with a different stepId (or direct reuse) fails
    await Approval.updateOne(
      { _id: approval._id },
      { $set: { stepId: 'step-send-2' } }
    );
    const second = await executeTool({
      runId: run._id,
      stepId: 'step-send-2',
      toolName: 'gmail.sendEmail',
      args: {
        subject: 'Nimbus Drive 2026',
        bodyTemplate: 'Hi {{name}}, apply now.',
        recipients
      },
      actor: 'worker-2'
    });

    expect(second.ok).toBe(false);
    expect(second.error.code).toBe('APPROVAL_REQUIRED');
  });

  it('normalizes recipients (order, case, duplicates) to match approval payloadHash', async () => {
    const run = await createTestRun();
    const [s1, s2] = seededStudents;

    await createApprovedRecord({
      runId: run._id,
      stepId: 'step-norm',
      subject: 'Sorted Invite',
      bodyTemplate: 'Apply here',
      recipients: [
        { rollNo: s1.rollNo, name: s1.name, email: s1.email },
        { rollNo: s2.rollNo, name: s2.name, email: s2.email }
      ]
    });

    // Reverse order, uppercase email, and duplicate recipient entry
    const res = await executeTool({
      runId: run._id,
      stepId: 'step-norm',
      toolName: 'gmail.sendEmail',
      args: {
        subject: 'Sorted Invite',
        bodyTemplate: 'Apply here',
        recipients: [
          { rollNo: s2.rollNo, name: s2.name, email: `  ${s2.email.toUpperCase()}  ` },
          { rollNo: s1.rollNo, name: s1.name, email: s1.email.toUpperCase() },
          { rollNo: s2.rollNo, name: s2.name, email: s2.email }
        ]
      },
      actor: 'agent'
    });

    expect(res.ok).toBe(true);
    expect(res.data.sentCount).toBe(2);
    expect(res.data.recipientEmails).toEqual(
      [s1.email, s2.email].sort((a, b) => a.localeCompare(b))
    );
  });

  it('blocks gmail.sendEmail with APPROVAL_MISMATCH when args change after approval', async () => {
    const run = await createTestRun();
    const s = seededStudents[0];
    const recipients = [{ rollNo: s.rollNo, name: s.name, email: s.email }];

    await createApprovedRecord({
      runId: run._id,
      stepId: 'step-mismatch',
      subject: 'Original Subject',
      bodyTemplate: 'Original Body',
      recipients
    });

    const res = await executeTool({
      runId: run._id,
      stepId: 'step-mismatch',
      toolName: 'gmail.sendEmail',
      args: {
        subject: 'Tampered Subject',
        bodyTemplate: 'Original Body',
        recipients
      },
      actor: 'agent'
    });

    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('APPROVAL_MISMATCH');
  });

  it('blocks recipients not in Student collection with RECIPIENT_NOT_ALLOWED', async () => {
    const run = await createTestRun();
    const recipients = [
      { rollNo: '99EXT001', name: 'External User', email: 'outsider@evil.example.com' }
    ];

    await createApprovedRecord({
      runId: run._id,
      stepId: 'step-allowlist',
      subject: 'Invite',
      bodyTemplate: 'Hello',
      recipients
    });

    const res = await executeTool({
      runId: run._id,
      stepId: 'step-allowlist',
      toolName: 'gmail.sendEmail',
      args: {
        subject: 'Invite',
        bodyTemplate: 'Hello',
        recipients
      },
      actor: 'agent'
    });

    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('RECIPIENT_NOT_ALLOWED');
  });

  it('blocks sends exceeding MAX_RECIPIENTS with LIMIT_EXCEEDED', async () => {
    const run = await createTestRun();
    const recipients = seededStudents.slice(0, 5).map((s) => ({
      rollNo: s.rollNo,
      name: s.name,
      email: s.email
    }));

    await createApprovedRecord({
      runId: run._id,
      stepId: 'step-cap',
      subject: 'Batch Drive',
      bodyTemplate: 'Hello',
      recipients
    });

    const res = await executeTool({
      runId: run._id,
      stepId: 'step-cap',
      toolName: 'gmail.sendEmail',
      args: {
        subject: 'Batch Drive',
        bodyTemplate: 'Hello',
        recipients
      },
      actor: 'agent',
      maxRecipients: 3
    });

    expect(res.ok).toBe(false);
    expect(res.error.code).toBe('LIMIT_EXCEEDED');
  });

  it('replays original unmasked result on idempotent repeat without re-executing', async () => {
    const run = await createTestRun();
    const s = seededStudents[0];
    const recipients = [{ rollNo: s.rollNo, name: s.name, email: s.email }];

    await createApprovedRecord({
      runId: run._id,
      stepId: 'step-idem',
      subject: 'Idempotent Drive',
      bodyTemplate: 'Hello',
      recipients
    });

    const first = await executeTool({
      runId: run._id,
      stepId: 'step-idem',
      toolName: 'gmail.sendEmail',
      args: { subject: 'Idempotent Drive', bodyTemplate: 'Hello', recipients },
      actor: 'agent'
    });
    const second = await executeTool({
      runId: run._id,
      stepId: 'step-idem',
      toolName: 'gmail.sendEmail',
      args: { subject: 'Idempotent Drive', bodyTemplate: 'Hello', recipients },
      actor: 'agent'
    });

    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
    // Original unmasked recipient email returned on idempotent replay
    expect(second.data.recipientEmails).toEqual([s.email]);

    const outbox = await MockOutbox.find({ runId: run._id, tool: 'gmail.sendEmail' }).lean();
    expect(outbox).toHaveLength(1);
  });

  it('handles concurrent duplicate calls (Promise.all) executing exactly once', async () => {
    const run = await createTestRun();

    const [r1, r2] = await Promise.all([
      executeTool({
        runId: run._id,
        stepId: 'step-concurrent',
        toolName: 'calendar.createEvent',
        args: {
          title: 'Nimbus OA',
          startIso: '2026-12-20T10:00:00Z',
          endIso: '2026-12-20T12:00:00Z'
        },
        actor: 'worker-a'
      }),
      executeTool({
        runId: run._id,
        stepId: 'step-concurrent',
        toolName: 'calendar.createEvent',
        args: {
          title: 'Nimbus OA',
          startIso: '2026-12-20T10:00:00Z',
          endIso: '2026-12-20T12:00:00Z'
        },
        actor: 'worker-b'
      })
    ]);

    const results = [r1, r2];
    const successes = results.filter((r) => r.ok);
    const inProgressErrors = results.filter((r) => !r.ok && r.error.code === 'IN_PROGRESS');

    expect(successes.length).toBeGreaterThanOrEqual(1);
    expect(successes.length + inProgressErrors.length).toBe(2);

    const outbox = await MockOutbox.find({ runId: run._id, tool: 'calendar.createEvent' }).lean();
    expect(outbox).toHaveLength(1);
  });

  it('enforces TIMEOUT via AbortSignal, leaves no MockOutbox entry, and blocks retry of timed-out external_send', async () => {
    const run = await createTestRun();
    const s = seededStudents[0];
    const recipients = [{ rollNo: s.rollNo, name: s.name, email: s.email }];

    const approval = await createApprovedRecord({
      runId: run._id,
      stepId: 'step-timeout',
      subject: 'Slow Send',
      bodyTemplate: 'Hello',
      recipients
    });

    const originalHandler = toolRegistry['gmail.sendEmail'].mockHandler;
    toolRegistry['gmail.sendEmail'].mockHandler = async (args, ctx) => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return originalHandler(args, ctx);
    };

    try {
      const timedOutRes = await executeTool({
        runId: run._id,
        stepId: 'step-timeout',
        toolName: 'gmail.sendEmail',
        args: { subject: 'Slow Send', bodyTemplate: 'Hello', recipients },
        actor: 'agent',
        timeoutMs: 25
      });

      expect(timedOutRes.ok).toBe(false);
      expect(timedOutRes.error.code).toBe('TIMEOUT');

      // Wait longer than the mock delay to confirm AbortSignal prevented late MockOutbox write
      await new Promise((resolve) => setTimeout(resolve, 140));

      const outbox = await MockOutbox.find({ runId: run._id }).lean();
      expect(outbox).toHaveLength(0);

      const approvalAfter = await Approval.findById(approval._id).lean();
      expect(approvalAfter.status).toBe('consumed');

      const execDoc = await ToolExecution.findOne({
        runId: run._id,
        stepId: 'step-timeout',
        toolName: 'gmail.sendEmail'
      }).lean();
      expect(execDoc.status).toBe('failed');
      expect(execDoc.errorCode).toBe('TIMEOUT');

      const failedAudit = await AuditEvent.findOne({
        runId: run._id,
        event: 'tool_call_failed'
      }).lean();
      expect(failedAudit).not.toBeNull();
      expect(failedAudit.errorCode).toBe('TIMEOUT');

      // Retrying the same send must be blocked (new approval required)
      const retryRes = await executeTool({
        runId: run._id,
        stepId: 'step-timeout',
        toolName: 'gmail.sendEmail',
        args: { subject: 'Slow Send', bodyTemplate: 'Hello', recipients },
        actor: 'agent'
      });
      expect(retryRes.ok).toBe(false);
      expect(retryRes.error.code).toBe('APPROVAL_REQUIRED');
    } finally {
      toolRegistry['gmail.sendEmail'].mockHandler = originalHandler;
    }
  });

  it('counts only distinct started stepIds toward MAX_STEPS_PER_RUN (blocked calls do not count)', async () => {
    const run = await createTestRun();

    // Two blocked calls should not consume step budget
    await executeTool({
      runId: run._id,
      stepId: 'bad-1',
      toolName: 'unknown.tool',
      args: {},
      maxStepsPerRun: 1
    });
    await executeTool({
      runId: run._id,
      stepId: 'bad-2',
      toolName: 'unknown.tool',
      args: {},
      maxStepsPerRun: 1
    });

    const firstStarted = await executeTool({
      runId: run._id,
      stepId: 'ok-1',
      toolName: 'sheets.readStudents',
      args: {},
      maxStepsPerRun: 1
    });
    expect(firstStarted.ok).toBe(true);

    const exceeded = await executeTool({
      runId: run._id,
      stepId: 'ok-2',
      toolName: 'sheets.readStudents',
      args: {},
      maxStepsPerRun: 1
    });
    expect(exceeded.ok).toBe(false);
    expect(exceeded.error.code).toBe('LIMIT_EXCEEDED');
  });

  it('fails clearly with NOT_IMPLEMENTED in TOOL_MODE=live for unimplemented tools', async () => {
    const run = await createTestRun();
    const originalLive = toolRegistry['gmail.listNewCirculars'].liveHandler;
    toolRegistry['gmail.listNewCirculars'].liveHandler = null;

    try {
      const res = await executeTool({
        runId: run._id,
        stepId: 'step-live',
        toolName: 'gmail.listNewCirculars',
        args: { limit: 5 },
        actor: 'agent',
        toolMode: 'live'
      });

      expect(res.ok).toBe(false);
      expect(res.error.code).toBe('NOT_IMPLEMENTED');
    } finally {
      toolRegistry['gmail.listNewCirculars'].liveHandler = originalLive;
    }
  });

  it('masks all raw emails and phone numbers in AuditEvent and MockOutbox records', async () => {
    const run = await createTestRun();
    const s = seededStudents[0];
    const recipients = [{ rollNo: s.rollNo, name: s.name, email: s.email }];

    await createApprovedRecord({
      runId: run._id,
      stepId: 'step-pii',
      subject: 'Contact +91-9876543210 for queries',
      bodyTemplate: `Reach out to ${s.email} or 9876543210`,
      recipients
    });

    const res = await executeTool({
      runId: run._id,
      stepId: 'step-pii',
      toolName: 'gmail.sendEmail',
      args: {
        subject: 'Contact +91-9876543210 for queries',
        bodyTemplate: `Reach out to ${s.email} or 9876543210`,
        recipients
      },
      actor: 'agent'
    });
    expect(res.ok).toBe(true);

    const audits = await getRunAuditTimeline(run._id);
    const outbox = await MockOutbox.find({ runId: run._id }).lean();

    const serializedAudits = JSON.stringify(audits);
    const serializedOutbox = JSON.stringify(outbox);

    expect(serializedAudits).not.toContain(s.email);
    expect(serializedAudits).not.toContain('9876543210');
    expect(serializedOutbox).not.toContain(s.email);
    expect(serializedOutbox).not.toContain('9876543210');

    const timelineText = formatAuditTimeline(audits);
    expect(timelineText).toContain('tool_call_started');
    expect(timelineText).toContain('tool_call_succeeded');
  });
});
