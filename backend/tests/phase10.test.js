import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { assertTestDatabase, connectDB, disconnectDB } from '../src/config/db.js';
import {
  Approval,
  AuditEvent,
  Circular,
  Memory,
  MockOutbox,
  Run,
  Student,
  ToolExecution,
  User
} from '../src/models/index.js';
import { generateSyntheticStudents, getSampleCirculars } from '../src/scripts/sampleData.js';
import { createAndLoginUser } from './helpers/authHelper.js';

let mongoServer;
let app;
let cleanCircular;
let authCookie = '';

async function cleanCollections() {
  assertTestDatabase(mongoose.connection.name);
  await Promise.all([
    Run.deleteMany({}),
    AuditEvent.deleteMany({}),
    Approval.deleteMany({}),
    Memory.deleteMany({}),
    Circular.deleteMany({}),
    Student.deleteMany({}),
    ToolExecution.deleteMany({}),
    MockOutbox.deleteMany({}),
    User.deleteMany({})
  ]);
}

beforeAll(async () => {
  const testDbName = process.env.MONGODB_DB_NAME;
  assertTestDatabase(testDbName);
  if (process.env.MONGODB_TEST_URI) {
    await connectDB(process.env.MONGODB_TEST_URI, { dbName: testDbName });
  } else {
    mongoServer = await MongoMemoryServer.create();
    await connectDB(mongoServer.getUri(), { dbName: testDbName });
  }
  app = createApp();
});

beforeEach(async () => {
  await cleanCollections();
  await Student.insertMany(generateSyntheticStudents('pilot.test@example.com'));
  const cleanSample = getSampleCirculars().find((s) => s.gmailMessageId === 'sample-clean-01-nimbus');
  cleanCircular = await Circular.create({ ...cleanSample, isSample: true, status: 'pending' });
  const auth = await createAndLoginUser({
    app,
    email: 'coord.phase10@example.com',
    name: 'Phase 10 Coordinator'
  });
  authCookie = auth.cookie;
});

afterAll(async () => {
  if (mongoose.connection.readyState === 1) {
    await cleanCollections();
  }
  await disconnectDB();
  if (mongoServer) {
    await mongoServer.stop();
  }
});

describe('Phase 10: Dashboard REST API & Strict Vite CORS', () => {
  it('enforces CORS strictly for configured Vite origin and blocks unknown origins', async () => {
    const allowedRes = await request(app)
      .get('/api/policies')
      .set('Cookie', authCookie)
      .set('Origin', 'http://localhost:5173');
    expect(allowedRes.status).toBe(200);
    expect(allowedRes.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(allowedRes.headers['access-control-allow-credentials']).toBe('true');

    const blockedRes = await request(app)
      .get('/api/policies')
      .set('Cookie', authCookie)
      .set('Origin', 'https://evil.example.com');
    expect(blockedRes.status).toBe(200);
    expect(blockedRes.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('serves overview metrics, circulars, runs trigger/list/detail/export, approvals, memories, and policies without exposing raw PII', async () => {
    // 1. Trigger a clean run via POST /api/runs/trigger
    const trigRes = await request(app)
      .post('/api/runs/trigger')
      .set('Cookie', authCookie)
      .send({ circularId: String(cleanCircular._id) });
    expect(trigRes.status).toBe(200);
    expect(trigRes.body.ok).toBe(true);
    expect(trigRes.body.status).toBe('awaiting_approval');
    const runId = trigRes.body.runId;
    const approvalId = trigRes.body.approvalId;

    // 2. Approve via REST so run completes and metrics update
    const appRes = await request(app)
      .post(`/api/approvals/${approvalId}/approve`)
      .set('Cookie', authCookie)
      .send({});
    expect(appRes.status).toBe(200);

    // 3. GET /api/overview
    const ovRes = await request(app).get('/api/overview').set('Cookie', authCookie);
    expect(ovRes.status).toBe(200);
    expect(ovRes.body.overview.totalRuns).toBe(1);
    expect(ovRes.body.overview.completedRuns).toBe(1);
    expect(ovRes.body.overview.studentsReached).toBe(6);
    expect(ovRes.body.overview.manualMinutesPerCircular).toBe(25);
    expect(ovRes.body.overview.estimatedMinutesSaved).toBe(25);

    // 4. GET /api/runs + GET /api/runs/:id + GET /api/runs/:id/export
    const runsRes = await request(app).get('/api/runs').set('Cookie', authCookie);
    expect(runsRes.status).toBe(200);
    expect(runsRes.body.runs).toHaveLength(1);

    const detailRes = await request(app).get(`/api/runs/${runId}`).set('Cookie', authCookie);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.run.status).toBe('completed');
    expect(detailRes.body.auditTimeline.length).toBeGreaterThanOrEqual(8);
    expect(JSON.stringify(detailRes.body)).not.toMatch(/pilot\.test\+[^@]+@example\.com/i);

    const exportRes = await request(app).get(`/api/runs/${runId}/export`).set('Cookie', authCookie);
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers['content-disposition']).toContain(`run-${runId}-audit.json`);
    expect(exportRes.body.auditTimeline.length).toBeGreaterThanOrEqual(8);
    expect(JSON.stringify(exportRes.body)).not.toMatch(/pilot\.test\+[^@]+@example\.com/i);

    // 5. GET /api/policies (read-only, no secrets)
    const polRes = await request(app).get('/api/policies').set('Cookie', authCookie);
    expect(polRes.status).toBe(200);
    expect(polRes.body.policies.tools.length).toBeGreaterThanOrEqual(8);
    expect(polRes.body.policies.limits.MAX_RECIPIENTS).toBe(100);
    expect(JSON.stringify(polRes.body)).not.toContain('GEMINI_API_KEY');
    expect(JSON.stringify(polRes.body)).not.toContain('MONGODB_URI');

    // 6. GET /api/circulars + GET /api/memories + GET /api/approvals
    const [circRes, memRes, listAppRes] = await Promise.all([
      request(app).get('/api/circulars').set('Cookie', authCookie),
      request(app).get('/api/memories').set('Cookie', authCookie),
      request(app).get('/api/approvals?status=all').set('Cookie', authCookie)
    ]);
    expect(circRes.status).toBe(200);
    expect(memRes.status).toBe(200);
    expect(listAppRes.status).toBe(200);
    expect(listAppRes.body.approvals).toHaveLength(1);
  });
});
