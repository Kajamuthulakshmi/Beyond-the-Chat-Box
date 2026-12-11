import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { assertTestDatabase, connectDB, disconnectDB } from '../src/config/db.js';
import {
  Approval,
  AuditEvent,
  Circular,
  Memory,
  MockOutbox,
  Run,
  Student
} from '../src/models/index.js';
import { assertDemoResetSafe, resetDemoDatabase } from '../src/scripts/demoReset.js';

let mongoServer;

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
  assertTestDatabase(mongoose.connection.name);
});

afterAll(async () => {
  if (mongoose.connection.readyState === 1) {
    await disconnectDB();
  }
  if (mongoServer) {
    await mongoServer.stop();
  }
});

describe('Phase 12: Demo Reset Safety Guard & Seeding', () => {
  it('refuses to run against non-dev databases or when NODE_ENV=production', () => {
    expect(() => assertDemoResetSafe('placementpilot', 'production')).toThrow(/production/i);
    expect(() => assertDemoResetSafe('placementpilot_prod', 'development')).toThrow(/non-dev/i);
    expect(() => assertDemoResetSafe('test', 'development')).toThrow(/non-dev/i);
    expect(() => assertDemoResetSafe('placementpilot_test', 'development')).toThrow(/non-dev/i);
    expect(() => assertDemoResetSafe('placementpilot', 'development')).not.toThrow();
    expect(() => assertDemoResetSafe('placementpilot_test', 'test', { allowTestDb: true })).not.toThrow();
  });

  it('clears prior run artifacts, reseeds 60 students and 15 pending circulars, and prepares sample-clean-01-nimbus', async () => {
    const staleCircular = await Circular.create({
      gmailMessageId: 'stale-demo-msg-1',
      subject: 'Old Drive',
      sender: 'hr@old.example.com',
      rawText: 'Old body',
      status: 'processed',
      isSample: false
    });
    const staleRun = await Run.create({
      circularId: staleCircular._id,
      status: 'completed',
      mode: 'mock'
    });
    await AuditEvent.create({
      runId: staleRun._id,
      stepId: '0',
      event: 'run_state_changed',
      phase: 'system',
      status: 'info'
    });
    await Approval.create({
      runId: staleRun._id,
      stepId: '1',
      toolName: 'gmail.sendEmail',
      originalPayloadHash: 'a'.repeat(64),
      originalPayload: {
        subject: 's',
        bodyTemplate: 'b',
        recipients: [{ rollNo: '23CSE001', name: 'Test Student', email: 'x@example.com' }]
      }
    });
    await Memory.create({
      scope: 'global',
      content: 'Old temporary memory',
      active: true
    });
    await MockOutbox.create({
      tool: 'gmail.sendEmail',
      runId: staleRun._id,
      stepId: '1',
      maskedPayload: { ok: true }
    });

    const summary = await resetDemoDatabase({
      seedEmailBase: 'demo.test@example.com',
      allowTestDb: true
    });

    expect(summary.students).toBe(60);
    expect(summary.circulars).toBe(15);
    expect(summary.readyCircular?.gmailMessageId).toBe('sample-clean-01-nimbus');
    expect(summary.readyCircular?.status).toBe('pending');

    expect(await Student.countDocuments()).toBe(60);
    expect(await Circular.countDocuments()).toBe(15);
    expect(await Circular.countDocuments({ status: 'pending' })).toBe(15);
    expect(await Run.countDocuments()).toBe(0);
    expect(await AuditEvent.countDocuments()).toBe(0);
    expect(await Approval.countDocuments()).toBe(0);
    expect(await Memory.countDocuments()).toBe(0);
    expect(await MockOutbox.countDocuments()).toBe(0);
  });
});
