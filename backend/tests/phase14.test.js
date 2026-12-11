import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { assertTestDatabase, connectDB, disconnectDB } from '../src/config/db.js';
import { runDemoE2e } from '../src/scripts/demoE2e.js';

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

afterAll(async () => {
  if (mongoose.connection.readyState === 1) {
    await disconnectDB();
  }
  if (mongoServer) {
    await mongoServer.stop();
  }
});

describe('Phase 14: End-to-End 7-Scenario Suite (demo:e2e)', () => {
  it('passes all 7 end-to-end scenarios (clean, approval replay, edit+remember+apply, ambiguous, injections, crash recovery, 0 PII leaks)', async () => {
    const { report } = await runDemoE2e({
      allowTestDb: true,
      writeEvidence: false
    });

    expect(report.mode).toBe('mock');
    expect(report.summary.totalScenarios).toBe(7);
    expect(report.scenarios.filter((s) => s.status !== 'PASS')).toEqual([]);
    expect(report.summary.failed).toBe(0);
    expect(report.summary.passed).toBe(7);
    expect(report.summary.allPassed).toBe(true);
    expect(report.scenarios.every((s) => s.status === 'PASS')).toBe(true);
    expect(JSON.stringify(report)).not.toMatch(/\+23[a-z]+\d+@/i);
  });
});
