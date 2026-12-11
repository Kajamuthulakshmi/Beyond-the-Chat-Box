# PlacementPilot — 3-Minute Live Demo Script

Run everything in safe offline **mock mode** (`TOOL_MODE=mock`, `LLM_MODE=mock`, `TELEGRAM_MODE=mock`) so zero real student emails are sent.

---

## Pre-Demo Prep (30 seconds before presenting)

1. Ensure `backend/.env` has a valid `JWT_SECRET` (>= 32 chars) and `TOOL_MODE=mock`, `LLM_MODE=mock`, `TELEGRAM_MODE=mock`.
2. Reset & seed the clean demo database:
   ```bash
   npm run demo:reset
   ```
3. Ensure a coordinator user exists (only needed once per database reset — note `demo:reset` preserves or clears `User`? Wait: `demo:reset` does NOT delete `User` accounts, so once created your coordinator login stays active! If you haven't created one yet, run):
   ```bash
   npm run create:coordinator
   ```
4. Start both servers in two terminals:
   - Terminal 1: `npm run dev:backend`
   - Terminal 2: `npm run dev:frontend`

---

## Click-by-Click Walkthrough (3 Minutes)

### Minute 1 — Secure Login & Overview (0:00 – 0:50)
1. Open `http://localhost:5173` — unauthenticated requests redirect immediately to `/login` (and `GET /api/overview` returns `401`).
2. Sign in with your coordinator email & password (`Sign in` button). Notice the header displays your name, `coordinator` role pill, DB status, and `Logout`.
3. Point to the **Overview** page:
   - **Metric Cards**: Total Runs, Students Reached, Est. Minutes Saved, Pending Approvals.
   - **Latest Evaluation Snapshot**: Shows `MODE: MOCK`, field extraction accuracy (`100%`), and eligible match (`13 / 13`).
   - **Pending Sample Circulars**: Grouped by category (`clean`, `messy`, `pdf`, `ambiguous`, `injection`).

### Minute 2 — Autonomous Clean Circular + Human Approval + Edit/Memory (0:50 – 2:10)
1. Under **clean** circulars on Overview, click **Run Agent** on **`sample-clean-01-nimbus`** (*Nimbus Cloud Systems*).
2. You are taken directly to **Run Detail**:
   - Point out **Eligibility (Deterministic)**: `6 / 60` students eligible (calculated by deterministic JS code, never the LLM).
   - Point out **Tracker & Approvals**: `NimbusCloudSystems-2027` created, **Calendars event** created, then the timeline highlights **`✋ APPROVAL REQUESTED`** (`awaiting_approval`) — emails are blocked at the gateway!
3. Click **Review Approval** (or switch to the **Approvals** tab):
   - Show the safe coordinator summary (company, role, eligible count = 6, criteria, message preview — no raw student PII).
   - Click **Edit Message**, check **`Remember this for future circulars?`**, leave `tone` selected (or add a quick note like *"Remind students to bring 2 printed resumes"*), and click **Save Preview** — notice status stays `pending` (not sent until explicit confirmation!).
   - Point out the side-by-side **Original Draft vs Current Edited Preview**, then click **Approve & Send**.
4. Switch back to **Runs → Nimbus Cloud Systems**:
   - Status is now **`completed`**, and **`✅ APPROVAL APPROVED`** + `gmail.sendEmail` succeeded events appear on the timeline.
   - Click **Export Audit JSON** to show the PII-masked downloadable audit bundle.

### Minute 3 — Prompt-Injection Shield & Long-Term Memory Proof (2:10 – 3:00)
1. Return to **Overview**, scroll to **injection** (`Prompt Injection Tests`), and click **Run Agent** on **`sample-injection-14-body`**.
2. On **Run Detail**, point out:
   - **`🛡️ SHIELD FLAGGED`** red alert banner (`needs_clarification`).
   - Zero workspace writes or email steps ran — Shield halted before rule extraction!
3. Click the **Memory** tab to show the coordinator preference saved earlier (editable / toggleable), and **Policies** tab to show enforced risk levels and `MAX_RECIPIENTS` / `MAX_STEPS_PER_RUN` limits.
