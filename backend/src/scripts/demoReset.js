import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { connectDB, disconnectDB } from '../config/db.js';
import { env } from '../config/env.js';
import {
  Approval,
  AuditEvent,
  Circular,
  Memory,
  Metric,
  MockOutbox,
  Run,
  Student,
  ToolExecution
} from '../models/index.js';
import { seedCollections } from './seed.js';

/**
 * Strict safety guard for demo:reset:
 * refuses if NODE_ENV is "production" or if target dbName is not strictly "placementpilot"
 * (tests may pass allowTestDb=true ONLY when targeting a *_test database).
 */
export function assertDemoResetSafe(
  dbName,
  nodeEnv = process.env.NODE_ENV || env.NODE_ENV,
  { allowTestDb = false } = {}
) {
  if (String(nodeEnv).toLowerCase() === 'production') {
    throw new Error('Safety guard: demo:reset refuses to run when NODE_ENV=production.');
  }
  const cleanDb = String(dbName || '').trim();
  if (cleanDb === 'placementpilot') {
    return;
  }
  if (allowTestDb && cleanDb.endsWith('_test')) {
    return;
  }
  throw new Error(
    `Safety guard: demo:reset refuses to run on non-dev database "${cleanDb}". Only "placementpilot" is allowed.`
  );
}

export async function resetDemoDatabase({
  seedEmailBase = env.SEED_EMAIL_BASE,
  allowTestDb = false
} = {}) {
  const activeDb = mongoose.connection.name;
  assertDemoResetSafe(activeDb, process.env.NODE_ENV || env.NODE_ENV, { allowTestDb });

  await Promise.all([
    Run.deleteMany({}),
    AuditEvent.deleteMany({}),
    Approval.deleteMany({}),
    Memory.deleteMany({}),
    Metric.deleteMany({}),
    ToolExecution.deleteMany({}),
    MockOutbox.deleteMany({}),
    Circular.deleteMany({}),
    Student.deleteMany({})
  ]);

  const seedSummary = await seedCollections({
    seedEmailBase,
    reset: false
  });

  // Reset aggregate metrics explicitly and highlight one clean circular ready to trigger
  await Metric.updateOne(
    { dateKey: 'aggregate' },
    {
      $set: {
        totalRuns: 0,
        completedRuns: 0,
        flaggedRuns: 0,
        studentsReached: 0,
        estimatedMinutesSaved: 0,
        avgRunDurationMs: 0,
        extractionAccuracyPct: 0
      }
    },
    { upsert: true }
  );

  const demoCircular = await Circular.findOne({ gmailMessageId: 'sample-clean-01-nimbus' })
    .select('gmailMessageId subject status')
    .lean();

  return {
    dbName: activeDb,
    students: seedSummary.totalStudentsInDb,
    circulars: seedSummary.totalSampleCircularsInDb,
    readyCircular: demoCircular
  };
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  (async () => {
    try {
      assertDemoResetSafe(env.MONGODB_DB_NAME, process.env.NODE_ENV || env.NODE_ENV);
      await connectDB(env.MONGODB_URI, { dbName: env.MONGODB_DB_NAME });
      const result = await resetDemoDatabase({ seedEmailBase: env.SEED_EMAIL_BASE });
      console.log('PlacementPilot demo environment reset complete:');
      console.log(`- Database:         ${result.dbName}`);
      console.log(`- Seeded Students:  ${result.students}`);
      console.log(`- Sample Circulars: ${result.circulars} (all pending)`);
      console.log(
        `- Ready for Demo:   ${result.readyCircular?.gmailMessageId} ("${result.readyCircular?.subject}") [${result.readyCircular?.status}]`
      );
      console.log('- Trigger in mock mode via Dashboard Overview ("Trigger Agent Run") or POST /api/runs/trigger.');
      await disconnectDB();
      process.exit(0);
    } catch (err) {
      console.error(`demo:reset aborted: ${err.message}`);
      try {
        if (mongoose.connection.readyState === 1) {
          await disconnectDB();
        }
      } catch {
        // ignore cleanup error
      }
      process.exit(1);
    }
  })();
}
