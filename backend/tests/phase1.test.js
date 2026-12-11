import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { parseEnv } from '../src/config/env.js';
import { assertTestDatabase, connectDB, disconnectDB } from '../src/config/db.js';
import { maskPii } from '../src/services/piiMasker.js';
import { computeApprovalPayloadHash } from '../src/services/payloadHash.js';
import {
  Approval,
  AuditEvent,
  CANONICAL_BRANCHES,
  Circular,
  Memory,
  Metric,
  Run,
  Student
} from '../src/models/index.js';
import { runSeed, seedCollections } from '../src/scripts/seed.js';

let mongoServer;

async function cleanTestCollections() {
  assertTestDatabase(mongoose.connection.name);
  await Promise.all([
    Approval.deleteMany({}),
    AuditEvent.deleteMany({}),
    Circular.deleteMany({}),
    Memory.deleteMany({}),
    Metric.deleteMany({}),
    Run.deleteMany({}),
    Student.deleteMany({})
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

  await cleanTestCollections();
});

afterAll(async () => {
  if (mongoose.connection.readyState === 1) {
    await cleanTestCollections();
  }
  await disconnectDB();
  if (mongoServer) {
    await mongoServer.stop();
  }
});

describe('Phase 1: Env Config, Models, Security Primitives, and Seed', () => {
  it('validates environment variables with Zod and enforces live-mode rules', () => {
    const mockCfg = parseEnv({
      TOOL_MODE: 'mock',
      SEED_EMAIL_BASE: 'coord@college.edu',
      TELEGRAM_COORDINATOR_CHAT_ID: '123456789',
      JWT_SECRET: 'placementpilot-vitest-only-jwt-secret-32chars'
    });
    expect(mockCfg.TOOL_MODE).toBe('mock');
    expect(mockCfg.MAX_RECIPIENTS).toBe(100);
    expect(mockCfg.GEMINI_MODEL).toBe('gemini-2.5-flash');

    expect(() =>
      parseEnv({
        TOOL_MODE: 'live',
        NODE_ENV: 'development',
        JWT_SECRET: 'placementpilot-vitest-only-jwt-secret-32chars'
      })
    ).toThrow(/MONGODB_URI is required when TOOL_MODE=live/);

    expect(() =>
      parseEnv({
        TOOL_MODE: 'mock',
        TELEGRAM_COORDINATOR_CHAT_ID: 'not-a-number',
        JWT_SECRET: 'placementpilot-vitest-only-jwt-secret-32chars'
      })
    ).toThrow(/TELEGRAM_COORDINATOR_CHAT_ID must be a numeric Telegram chat ID/);
  });

  it('masks PII in objects and automatically masks AuditEvent fields on save', async () => {
    const masked = maskPii({
      email: 'student.alpha@example.com',
      phone: '+91-9876543210',
      apiKey: 'super-secret-value'
    });
    expect(masked.email).toBe('s***@example.com');
    expect(masked.phone).toBe('******3210');
    expect(masked.apiKey).toBe('[REDACTED]');

    const fakeRunId = new mongoose.Types.ObjectId();
    const audit = await AuditEvent.create({
      runId: fakeRunId,
      stepIndex: 0,
      phase: 'tool',
      toolName: 'send_student_emails',
      riskLevel: 'external_send',
      status: 'started',
      rationale: 'Sending invite to student.beta@example.com',
      maskedArgs: {
        recipients: [{ name: 'Student', email: 'student.beta@example.com' }]
      }
    });

    expect(audit.rationale).toContain('s***@example.com');
    expect(audit.rationale).not.toContain('student.beta@example.com');
    expect(audit.maskedArgs.recipients[0].email).toBe('s***@example.com');
  });

  it('computes payload hash over all security-relevant fields and detects any mutation', () => {
    const base = {
      runId: '6757f1b50000000000000001',
      stepIndex: 3,
      toolName: 'send_student_emails',
      subject: 'Nimbus Drive 2026',
      bodyTemplate: 'Hello {{name}}, apply by Friday.',
      recipients: [
        { rollNo: '22CSE001', name: 'Aarav', email: 'a+22cse001@example.com' },
        { rollNo: '22IT002', name: 'Ananya', email: 'a+22it002@example.com' }
      ]
    };

    const h1 = computeApprovalPayloadHash(base);
    // Different recipient order produces identical canonical hash
    const hSame = computeApprovalPayloadHash({
      ...base,
      recipients: [base.recipients[1], base.recipients[0]]
    });
    expect(h1).toBe(hSame);

    // Mutating any security-relevant field changes the hash
    expect(computeApprovalPayloadHash({ ...base, runId: '6757f1b50000000000000002' })).not.toBe(h1);
    expect(computeApprovalPayloadHash({ ...base, stepIndex: 4 })).not.toBe(h1);
    expect(computeApprovalPayloadHash({ ...base, toolName: 'send_reminder_emails' })).not.toBe(h1);
    expect(computeApprovalPayloadHash({ ...base, subject: 'Changed Subject' })).not.toBe(h1);
    expect(computeApprovalPayloadHash({ ...base, bodyTemplate: 'Changed body' })).not.toBe(h1);
    expect(
      computeApprovalPayloadHash({
        ...base,
        recipients: [{ rollNo: '22CSE001', name: 'Aarav', email: 'attacker@evil.example' }]
      })
    ).not.toBe(h1);
  });

  it('supports atomic single-use Approval consumption and rejects reuse', async () => {
    const runId = new mongoose.Types.ObjectId();
    const payload = {
      subject: 'Test Subject',
      bodyTemplate: 'Hi {{name}}',
      recipients: [{ rollNo: '22CSE001', name: 'Aarav', email: 'a+22cse001@example.com' }]
    };
    const hash = computeApprovalPayloadHash({
      runId,
      stepIndex: 2,
      toolName: 'send_student_emails',
      ...payload
    });

    const approval = await Approval.create({
      runId,
      stepIndex: 2,
      kind: 'initial',
      toolName: 'send_student_emails',
      status: 'approved',
      originalPayload: payload,
      originalPayloadHash: hash,
      approvedPayloadHash: hash,
      authorizedCoordinatorChatId: '999999',
      decisionBy: 'telegram',
      decisionActorId: '999999',
      decidedAt: new Date()
    });

    // First atomic consume succeeds
    const firstConsume = await Approval.findOneAndUpdate(
      { _id: approval._id, status: 'approved', approvedPayloadHash: hash },
      { $set: { status: 'consumed', consumedAt: new Date(), consumedByWorker: 'worker-1' } },
      { new: true }
    );
    expect(firstConsume).not.toBeNull();
    expect(firstConsume.status).toBe('consumed');

    // Second atomic consume must fail (returns null)
    const secondConsume = await Approval.findOneAndUpdate(
      { _id: approval._id, status: 'approved', approvedPayloadHash: hash },
      { $set: { status: 'consumed', consumedAt: new Date(), consumedByWorker: 'worker-2' } },
      { new: true }
    );
    expect(secondConsume).toBeNull();
  });

  it('seeds 60 synthetic students and 15 sample circulars across all categories idempotently', async () => {
    const summary1 = await seedCollections({ seedEmailBase: 'pilot.test@example.com' });
    expect(summary1.totalStudentsInDb).toBe(60);
    expect(summary1.totalSampleCircularsInDb).toBe(15);

    // Re-running seed must be idempotent
    const summary2 = await seedCollections({ seedEmailBase: 'pilot.test@example.com' });
    expect(summary2.totalStudentsInDb).toBe(60);
    expect(summary2.totalSampleCircularsInDb).toBe(15);

    const students = await Student.find().lean();
    expect(students).toHaveLength(60);
    const branches = new Set(students.map((s) => s.branch));
    for (const b of CANONICAL_BRANCHES) {
      expect(branches.has(b)).toBe(true);
    }
    expect(students.some((s) => s.branchRaw === 'Information Technology')).toBe(true);
    expect(students.every((s) => s.email.startsWith('pilot.test+'))).toBe(true);

    const circulars = await Circular.find({ isSample: true }).lean();
    expect(circulars).toHaveLength(15);

    const countsByCategory = circulars.reduce((acc, c) => {
      acc[c.sampleCategory] = (acc[c.sampleCategory] || 0) + 1;
      return acc;
    }, {});

    expect(countsByCategory).toEqual({
      clean: 6,
      messy: 3,
      pdf: 2,
      ambiguous: 2,
      prompt_injection: 2
    });

    const metric = await Metric.findOne({ dateKey: 'aggregate' }).lean();
    expect(metric).not.toBeNull();

    // Ensure Run & Memory models also instantiate cleanly
    const run = await Run.create({ circularId: circulars[0]._id, status: 'queued' });
    const mem = await Memory.create({
      scope: 'global',
      content: 'Prefer concise deadlines in subject lines',
      sourceRunId: run._id
    });
    expect(run.status).toBe('queued');
    expect(mem.active).toBe(true);
  });

  it('enforces database separation and safety guards for tests and seed', async () => {
    expect(mongoose.connection.name).toBe('placementpilot_test');
    expect(mongoose.connection.name.endsWith('_test')).toBe(true);

    expect(() => assertTestDatabase('placementpilot')).toThrow(/must end with "_test"/);
    expect(() => assertTestDatabase('test')).toThrow(/must end with "_test"/);

    await expect(
      connectDB('mongodb://127.0.0.1:27017', { dbName: 'placementpilot' })
    ).rejects.toThrow(/must end with "_test"/);

    await expect(
      runSeed({ inMemory: true, nodeEnv: 'production' })
    ).rejects.toThrow(/NODE_ENV is "production"/);
  });
});
