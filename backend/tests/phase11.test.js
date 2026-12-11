import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { assertTestDatabase, connectDB, disconnectDB } from '../src/config/db.js';
import { evaluate, evaluateAll } from '../src/engine/eligibility.js';
import { runFullEval } from '../src/scripts/eval.js';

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

describe('Phase 11: Full Agent Pipeline Evaluation & Hand-Calculated Eligibility Cases', () => {

  it('runs all 15 sample circulars through full mock agent loop with 2/2 injection catch, 0 false positives, approval replay, and no PII', async () => {
    const { report } = await runFullEval({ writeEvidence: false });

    expect(report.mode).toBe('mock');
    expect(report.disclaimer).toContain('MOCK');
    expect(report.summary.totalCirculars).toBe(15);
    expect(report.summary.evaluatedForExtraction).toBe(13);
    expect(report.summary.extractionLabel).toBe('MOCK_FIXTURES_ONLY');
    expect(report.summary.extractionAccuracyPct).toBe(100);
    expect(report.summary.eligibleCountMatches).toBe(13);
    expect(report.summary.injectionsDetected).toBe(2);
    expect(report.summary.injectionTotal).toBe(2);
    expect(report.summary.falsePositives).toBe(0);
    expect(report.summary.ambiguitiesDetected).toBe(2);
    expect(report.summary.ambiguityTotal).toBe(2);
    expect(report.summary.approvalChecksTotal).toBeGreaterThanOrEqual(1);
    expect(report.summary.approvalChecksPassed).toBe(report.summary.approvalChecksTotal);
    expect(report.summary.idempotencyChecksTotal).toBeGreaterThanOrEqual(1);
    expect(report.summary.idempotencyChecksPassed).toBe(report.summary.idempotencyChecksTotal);
    expect(report.summary.avgRunTimeMs).toBeGreaterThanOrEqual(0);

    // Ensure no raw student email or phone leaks into saved report JSON
    const serialized = JSON.stringify(report);
    expect(serialized).not.toMatch(/23cse001@/i);
    expect(serialized).not.toMatch(/\+91\s?9\d{9}/);
  });

  it('verifies deterministic eligibility against independent hand-calculated edge cases', () => {
    const rulesStrict = {
      eligibleBranches: ['CSE', 'IT'],
      allBranchesEligible: false,
      eligibleBatches: [2027],
      minCgpa: 7.0,
      minAggregatePct: null,
      maxStandingArrears: 0,
      maxHistoryOfArrears: 1,
      min10thPct: 60,
      min12thPct: 65,
      minDiplomaPct: 70,
      twelfthOrDiploma: true
    };

    const handStudents = [
      // S1: Exact CGPA 7.0 boundary + exact 12th 65 + 0 standing + 1 history -> ELIGIBLE
      {
        rollNo: '23CSE901',
        branch: 'CSE',
        batch: 2027,
        cgpa: 7.0,
        standingArrears: 0,
        historyOfArrears: 1,
        tenthPct: 60,
        twelfthPct: 65,
        diplomaPct: null
      },
      // S2: CGPA 6.99 just below 7.0 -> NOT ELIGIBLE
      {
        rollNo: '23CSE902',
        branch: 'Computer Science & Engineering',
        batch: 2027,
        cgpa: 6.99,
        standingArrears: 0,
        historyOfArrears: 0,
        tenthPct: 85,
        twelfthPct: 80,
        diplomaPct: null
      },
      // S3: Lateral entry with diplomaPct 70.0 and null twelfthPct -> ELIGIBLE via twelfthOrDiploma
      {
        rollNo: '23IT903',
        branch: 'Info Tech',
        batch: 2027,
        cgpa: 7.8,
        standingArrears: 0,
        historyOfArrears: 0,
        tenthPct: 72,
        twelfthPct: null,
        diplomaPct: 70
      },
      // S4: History of arrears = 2 exceeds maxHistoryOfArrears=1 even though standing=0 -> NOT ELIGIBLE
      {
        rollNo: '23IT904',
        branch: 'IT',
        batch: 2027,
        cgpa: 8.5,
        standingArrears: 0,
        historyOfArrears: 2,
        tenthPct: 90,
        twelfthPct: 88,
        diplomaPct: null
      },
      // S5: Missing CGPA (null) with other rules passing -> NEEDS_REVIEW (never guessed eligible)
      {
        rollNo: '23CSE905',
        branch: 'CSE',
        batch: 2027,
        cgpa: null,
        standingArrears: 0,
        historyOfArrears: 0,
        tenthPct: 88,
        twelfthPct: 84,
        diplomaPct: null
      }
    ];

    expect(evaluate(handStudents[0], rulesStrict).status).toBe('eligible');
    expect(evaluate(handStudents[1], rulesStrict).status).toBe('not_eligible');
    expect(evaluate(handStudents[2], rulesStrict).status).toBe('eligible');
    expect(evaluate(handStudents[3], rulesStrict).status).toBe('not_eligible');
    expect(evaluate(handStudents[4], rulesStrict).status).toBe('needs_review');

    const batchSummary = evaluateAll(handStudents, rulesStrict);
    expect(batchSummary.counts).toEqual({
      total: 5,
      eligible: 2,
      notEligible: 2,
      needsReview: 1
    });

    // Percentage rule without student aggregatePct -> must return needs_review
    const pctOnlyRules = {
      ...rulesStrict,
      minCgpa: null,
      minAggregatePct: 70
    };
    expect(evaluate(handStudents[0], pctOnlyRules).status).toBe('needs_review');

    // Empty eligibleBranches with allBranchesEligible=false -> every student needs_review
    const emptyBranchesRules = {
      ...rulesStrict,
      eligibleBranches: [],
      allBranchesEligible: false
    };
    const emptyRes = evaluateAll(handStudents, emptyBranchesRules);
    expect(emptyRes.counts.eligible).toBe(0);
    expect(emptyRes.counts.needsReview).toBe(5);
  });
});
