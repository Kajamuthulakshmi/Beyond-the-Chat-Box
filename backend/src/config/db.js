import mongoose from 'mongoose';
import { env } from './env.js';
import { logger } from './logger.js';
import { maskPiiString } from '../services/piiMasker.js';

/**
 * Safety guard for tests and any destructive test cleanup:
 * refuses to run if the database name does not end with "_test".
 */
export function assertTestDatabase(dbName) {
  if (!dbName || typeof dbName !== 'string' || !dbName.trim().endsWith('_test')) {
    throw new Error(
      `Safety guard: refusing to run test operation against database "${dbName}". Test database name must end with "_test".`
    );
  }
}

/**
 * Safety guard for the seed script:
 * refuses to run when NODE_ENV is "production".
 */
export function assertSeedSafe(nodeEnv = process.env.NODE_ENV || env.NODE_ENV) {
  if (nodeEnv === 'production') {
    throw new Error(
      'Safety guard: refusing to run seed script when NODE_ENV is "production".'
    );
  }
}

/**
 * Translate raw Mongoose/MongoDB connection errors into beginner-friendly
 * messages without ever exposing credentials or the raw connection string.
 */
export function formatMongoConnectionError(err) {
  const raw = String(err?.message || '');
  const code = err?.code;
  const codeName = err?.codeName;

  if (
    code === 8000 ||
    codeName === 'AtlasError' ||
    /auth(?:entication)? failed|bad auth|auth error/i.test(raw)
  ) {
    return 'MongoDB authentication failed: check your username and password in MONGODB_URI.';
  }

  if (
    /querySrv|ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(raw)
  ) {
    return 'MongoDB DNS / cluster host not found: check the cluster hostname in MONGODB_URI.';
  }

  if (
    err?.name === 'MongooseServerSelectionError' ||
    /server selection timed out|timed out|ETIMEDOUT|ECONNREFUSED/i.test(raw)
  ) {
    return 'MongoDB server selection timed out (IP may not be whitelisted): check MongoDB Atlas Network Access and verify the cluster is running.';
  }

  return `MongoDB connection failed: ${maskPiiString(raw)}`;
}

/**
 * Connect Mongoose to MongoDB Atlas (or a test URI in isolated test runs)
 * using an explicit dbName rather than relying on the URI default ("test").
 */
export async function connectDB(uri, { dbName } = {}) {
  if (!uri || typeof uri !== 'string' || uri.trim() === '') {
    throw new Error('MONGODB_URI is required to connect to MongoDB.');
  }

  // Reject unreplaced template placeholders (e.g. <username>, <password>, <cluster>)
  if (/<[^>]+>/.test(uri)) {
    throw new Error(
      'MONGODB_URI still contains placeholder text (such as <username>, <password>, or <cluster>). Please paste your real Atlas connection string into .env.'
    );
  }

  const resolvedDbName = (dbName || process.env.MONGODB_DB_NAME || env.MONGODB_DB_NAME || '').trim();
  if (!resolvedDbName) {
    throw new Error('MONGODB_DB_NAME is required and must not be empty.');
  }

  if ((process.env.NODE_ENV || env.NODE_ENV) === 'test') {
    assertTestDatabase(resolvedDbName);
  }

  if (mongoose.connection.readyState === 1) {
    if (mongoose.connection.name !== resolvedDbName) {
      throw new Error(
        `Already connected to "${mongoose.connection.name}", cannot switch to "${resolvedDbName}" without disconnecting.`
      );
    }
    return mongoose.connection;
  }

  mongoose.set('strictQuery', true);

  try {
    await mongoose.connect(uri, {
      dbName: resolvedDbName,
      serverSelectionTimeoutMS: 10000,
      maxPoolSize: 10
    });
  } catch (err) {
    throw new Error(formatMongoConnectionError(err));
  }

  logger.info({ dbName: mongoose.connection.name }, 'Connected to MongoDB');
  return mongoose.connection;
}

/**
 * Gracefully close the active Mongoose connection.
 */
export async function disconnectDB() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
    logger.info('Disconnected from MongoDB');
  }
}
