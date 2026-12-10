import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { assertSeedSafe, connectDB, disconnectDB } from '../config/db.js';
import { logger } from '../config/logger.js';
import { Circular, Metric, Student } from '../models/index.js';
import { generateSyntheticStudents, getSampleCirculars } from './sampleData.js';

/**
 * Idempotently upsert all 60 synthetic students, 15 sample circulars,
 * and initialize the aggregate Metric document if absent.
 */
export async function seedCollections({ seedEmailBase = env.SEED_EMAIL_BASE } = {}) {
  assertSeedSafe(process.env.NODE_ENV || env.NODE_ENV);

  const students = generateSyntheticStudents(seedEmailBase);
  const circulars = getSampleCirculars();

  let studentsUpserted = 0;
  for (const s of students) {
    await Student.updateOne(
      { rollNo: s.rollNo },
      { $set: s },
      { upsert: true }
    );
    studentsUpserted++;
  }

  let circularsUpserted = 0;
  for (const c of circulars) {
    await Circular.updateOne(
      { gmailMessageId: c.gmailMessageId },
      {
        $set: {
          subject: c.subject,
          sender: c.sender,
          receivedAt: c.receivedAt,
          rawText: c.rawText,
          attachmentNames: c.attachmentNames,
          pdfText: c.pdfText,
          isSample: true,
          sampleCategory: c.sampleCategory,
          expectedRules: c.expectedRules
        },
        $setOnInsert: {
          status: 'pending',
          extractedRules: null
        }
      },
      { upsert: true }
    );
    circularsUpserted++;
  }

  await Metric.updateOne(
    { dateKey: 'aggregate' },
    {
      $setOnInsert: {
        dateKey: 'aggregate',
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

  const studentCount = await Student.countDocuments();
  const circularCount = await Circular.countDocuments({ isSample: true });

  return {
    dbName: mongoose.connection.name,
    studentsUpserted,
    circularsUpserted,
    totalStudentsInDb: studentCount,
    totalSampleCircularsInDb: circularCount
  };
}

/**
 * Connect to MongoDB (Atlas via MONGODB_URI, or temporary mongodb-memory-server when --in-memory is passed),
 * run seedCollections(), and cleanly disconnect.
 */
export async function runSeed({
  inMemory = false,
  uri = env.MONGODB_URI,
  dbName = process.env.MONGODB_DB_NAME || env.MONGODB_DB_NAME,
  seedEmailBase = env.SEED_EMAIL_BASE,
  nodeEnv = process.env.NODE_ENV || env.NODE_ENV
} = {}) {
  assertSeedSafe(nodeEnv);

  let memoryServer = null;
  let targetUri = uri;

  if (inMemory) {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    memoryServer = await MongoMemoryServer.create();
    targetUri = memoryServer.getUri();
    logger.info({ dbName }, 'Seed running against temporary mongodb-memory-server (--in-memory)');
  }

  if (!targetUri) {
    throw new Error(
      'MONGODB_URI is not set in .env. Configure MongoDB Atlas MONGODB_URI or pass --in-memory to test locally.'
    );
  }

  try {
    await connectDB(targetUri, { dbName });
    const summary = await seedCollections({ seedEmailBase });
    return summary;
  } finally {
    await disconnectDB();
    if (memoryServer) {
      await memoryServer.stop();
    }
  }
}

// Execute when invoked directly from CLI
const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const inMemory = process.argv.includes('--in-memory');
  runSeed({ inMemory })
    .then((summary) => {
      console.log('Seed completed successfully:', JSON.stringify(summary, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error('Seed failed:', err.message);
      process.exit(1);
    });
}
