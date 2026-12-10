# PlacementPilot

Autonomous AI agent for college placement circular processing, eligibility verification, coordinator approvals, and student outreach.

## Database Configuration & Isolation

Tests and the development application **never** share the same MongoDB database:

- **Development / Live App**:
  - Set `MONGODB_URI` and an explicit `MONGODB_DB_NAME` (default: `placementpilot`) in `backend/.env` (copied from `.env.example`).
  - `connectDB()` passes `dbName: MONGODB_DB_NAME` explicitly to `mongoose.connect()` rather than relying on the URI default (`test`).
- **Tests (Vitest)**:
  - Configured in `backend/vitest.config.js` and `backend/tests/setup.js` (not via `.env`) with `NODE_ENV=test` and `MONGODB_DB_NAME=placementpilot_test`.
  - Uses `mongodb-memory-server` by default, or `MONGODB_TEST_URI` if provided, always connecting with `dbName: placementpilot_test`.
- **Safety Guards**:
  - `assertTestDatabase(dbName)` refuses to connect or run destructive test cleanups (`deleteMany`, etc.) unless the active database name ends with `_test`.
  - `assertSeedSafe(nodeEnv)` refuses to run the seed script when `NODE_ENV=production`.

## Live Integration Safety (`LIVE_SEND_ALLOWED_PATTERN` & `TELEGRAM_MODE`)

- **`LIVE_SEND_ALLOWED_PATTERN`**:
  - In `TOOL_MODE=live`, the gateway blocks any `gmail.sendEmail` recipient whose email does not match `LIVE_SEND_ALLOWED_PATTERN` (default derived from `SEED_EMAIL_BASE`, e.g. `myname+*@gmail.com`) with `RECIPIENT_NOT_ALLOWED`.
  - This prevents emailing real external people during development/hackathon demos while still validating against the Google master sheet allowlist.
- **`TELEGRAM_MODE=mock|live`** (default `mock`):
  - Independent of `TOOL_MODE`. When `TELEGRAM_MODE=mock`, `telegram.notifyCoordinator` records notifications to `MockOutbox` without requiring `TELEGRAM_BOT_TOKEN` or `TELEGRAM_COORDINATOR_CHAT_ID`.
  - Switch to `TELEGRAM_MODE=live` later by setting `TELEGRAM_BOT_TOKEN` and `TELEGRAM_COORDINATOR_CHAT_ID` in `backend/.env`.

## Google OAuth & Live Verification Scripts

1. Configure `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI=http://localhost:4000/oauth2callback`, and `GOOGLE_MASTER_SHEET_ID` in `backend/.env`.
2. Stop `npm run dev` so port `4000` is free, then run:
   ```bash
   npm run google:auth
   ```
   The OAuth token is saved locally to `backend/.secrets/google-token.json` (gitignored).
3. Export synthetic students and verify integrations through the gateway:
   ```bash
   npm run sheets:export-students
   npm run check:gmail
   npm run check:sheets
   npm run check:calendar
   npm run check:telegram
   npm run check:send
   ```

## Core Commands

```bash
# Run isolated Vitest suite (uses placementpilot_test)
npm test

# Seed MongoDB Atlas (requires backend/.env with MONGODB_URI)
npm run seed

# Inspect a run's audit timeline
npm run audit:show -- <runId>
```

## Autonomous Agent Loop, Approvals, Background Jobs & Memory (Phases 5–8)

- **Agent Loop & Plan Validation** (`backend/src/agent/planner.js`, `planValidator.js`, `loop.js`):
  - State machine persisted in MongoDB after every transition/step: `queued`, `understanding`, `planning`, `executing`, `awaiting_approval`, `needs_clarification`, `completed`, `failed`, `cancelled`.
  - Every tool call routes strictly through `executeTool()` in `backend/src/tools/gateway.js`.
  - Interrupted runs automatically recover on startup via `resumePendingRuns()` with atomic worker leases (`lockOwner` / `lockExpiresAt`) and `ToolExecution` idempotency.
- **Human Approval Flow** (`backend/src/services/approvalService.js`, `routes/approvals.js`, `routes/telegramWebhook.js`, `integrations/telegramBot.js`):
  - REST endpoints: `GET /api/approvals`, `GET /api/approvals/:id`, `POST /api/approvals/:id/approve`, `POST /api/approvals/:id/edit` (preview diff without sending), `POST /api/approvals/:id/reject`.
  - Telegram callback buttons (`POST /api/telegram/webhook` or `getUpdates` polling when `TELEGRAM_MODE=live` and `TELEGRAM_POLLING_ENABLED=true`) authenticate `TELEGRAM_COORDINATOR_CHAT_ID` and deduplicate `callback_query.id`.
- **Background Runner & Reminders** (`backend/src/jobs/scheduler.js`, `agenda.js`):
  - `node-cron` Gmail polling (`GMAIL_POLL_CRON`) with `BACKGROUND_POLLING_ENABLED`, sender/subject filtering (`ALLOWED_CIRCULAR_SENDERS`, `ALLOWED_CIRCULAR_SUBJECT_KEYWORDS`), and atomic `gmailMessageId` duplicate prevention.
  - Persistent MongoDB-backed `Agenda` (`@agendajs/mongo-backend`) reminder jobs (`REMINDER_HOURS_BEFORE_DEADLINE`) read tracker registration statuses via `executeTool('sheets.readTrackerRows')`, skip registered students, and always require fresh human approval before sending reminders.
- **Long-Term Scoped Memory** (`backend/src/memory/memoryService.js`, `routes/memories.js`):
  - REST endpoints: `GET /api/memories`, `GET /api/memories/:id`, `POST /api/memories` (requires `confirmed: true`), `PATCH /api/memories/:id`, `POST /api/memories/:id/deactivate`, `POST /api/memories/:id/reactivate`.
  - Supports `global`, `branch_normalization`, `company_rule` (strictly isolated per company), `tone`, and `circular_correction`, recording `memory_applied` audit events cleanly without PII.
