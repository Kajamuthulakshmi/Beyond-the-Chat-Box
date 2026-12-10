# PlacementPilot

Autonomous AI agent for college placement circular processing, eligibility verification, coordinator approvals, and student outreach.

## Database Configuration & Isolation

Tests and the development application **never** share the same MongoDB database:

- **Development / Live App**:
  - Set `MONGODB_URI` and an explicit `MONGODB_DB_NAME` (default: `placementpilot`) in `.env` (copied from `.env.example`).
  - `connectDB()` passes `dbName: MONGODB_DB_NAME` explicitly to `mongoose.connect()` rather than relying on the URI default (`test`).
- **Tests (Vitest)**:
  - Configured in `backend/vitest.config.js` and `backend/tests/setup.js` (not via `.env`) with `NODE_ENV=test` and `MONGODB_DB_NAME=placementpilot_test`.
  - Uses `mongodb-memory-server` by default, or `MONGODB_TEST_URI` if provided, always connecting with `dbName: placementpilot_test`.
- **Safety Guards**:
  - `assertTestDatabase(dbName)` refuses to connect or run destructive test cleanups (`deleteMany`, etc.) unless the active database name ends with `_test`.
  - `assertSeedSafe(nodeEnv)` refuses to run the seed script when `NODE_ENV=production`.

## Commands (Phase 1)

```bash
# Run isolated Vitest suite (uses placementpilot_test)
npm test

# Seed MongoDB Atlas (requires .env with MONGODB_URI and MONGODB_DB_NAME=placementpilot)
npm run seed

# Seed against temporary in-memory MongoDB (for local verification without .env)
npm run seed:memory
```
