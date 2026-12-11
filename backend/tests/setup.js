import { assertTestDatabase } from '../src/config/db.js';

// Enforce isolated test database and mock modes configured by Vitest (never editing .env)
process.env.NODE_ENV = 'test';
process.env.TOOL_MODE = 'mock';
process.env.TELEGRAM_MODE = 'mock';
process.env.LLM_MODE = 'mock';
process.env.JWT_SECRET =
  process.env.JWT_SECRET || 'placementpilot-vitest-only-jwt-secret-32chars';
if (!process.env.MONGODB_DB_NAME || !process.env.MONGODB_DB_NAME.endsWith('_test')) {
  process.env.MONGODB_DB_NAME = 'placementpilot_test';
}

assertTestDatabase(process.env.MONGODB_DB_NAME);
