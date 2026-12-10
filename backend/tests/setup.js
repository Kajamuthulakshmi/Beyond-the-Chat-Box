import { assertTestDatabase } from '../src/config/db.js';

// Enforce isolated test database name configured by Vitest (never ".env" dev DB or default "test")
process.env.NODE_ENV = 'test';
if (!process.env.MONGODB_DB_NAME || !process.env.MONGODB_DB_NAME.endsWith('_test')) {
  process.env.MONGODB_DB_NAME = 'placementpilot_test';
}

assertTestDatabase(process.env.MONGODB_DB_NAME);
