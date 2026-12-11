import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['./tests/setup.js'],
    env: {
      NODE_ENV: 'test',
      MONGODB_DB_NAME: 'placementpilot_test',
      TOOL_MODE: 'mock',
      TELEGRAM_MODE: 'mock',
      LLM_MODE: 'mock',
      JWT_SECRET: 'placementpilot-vitest-only-jwt-secret-32chars'
    },
    testTimeout: 30000,
    hookTimeout: 30000,
    pool: 'forks',
    fileParallelism: false
  }
});
