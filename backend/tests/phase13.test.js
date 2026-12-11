import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { createApp } from '../src/app.js';
import { assertTestDatabase, connectDB, disconnectDB } from '../src/config/db.js';
import { parseEnv } from '../src/config/env.js';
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
import {
  assertCreateUserSafe,
  createCoordinatorUser
} from '../src/scripts/createCoordinator.js';
import { generateSyntheticStudents, getSampleCirculars } from '../src/scripts/sampleData.js';
import { createAndLoginUser } from './helpers/authHelper.js';

let mongoServer;
let app;
let cleanCircular;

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

describe('Phase 13: Coordinator Login, JWT Cookie Auth, Rate Limit, RBAC & Audit Attribution', () => {
  it('requires valid non-placeholder JWT_SECRET (>= 32 chars) in env validation and enforces create:coordinator DB safety guard', async () => {
    expect(() => parseEnv({})).toThrow(/JWT_SECRET/i);
    expect(() => parseEnv({ JWT_SECRET: 'short-secret' })).toThrow(/at least 32/i);
    expect(() =>
      parseEnv({ JWT_SECRET: 'your_random_jwt_secret_at_least_32_characters_long' })
    ).toThrow(/placeholder/i);

    expect(() => assertCreateUserSafe('placementpilot_prod', 'development')).toThrow(/Safety guard/i);
    expect(() => assertCreateUserSafe('placementpilot', 'production')).toThrow(/production/i);
    expect(() =>
      assertCreateUserSafe('placementpilot', 'production', { force: true })
    ).not.toThrow();

    const coord = await createCoordinatorUser({
      name: 'Ada Lovelace',
      email: 'ADA.COORD@example.com',
      password: 'CoordinatorPassword#2026',
      role: 'coordinator'
    });
    expect(coord.email).toBe('ada.coord@example.com');
    expect(coord.role).toBe('coordinator');

    const stored = await User.findById(coord.id);
    expect(stored.passwordHash).toMatch(/^\$2[aby]\$12\$/);
    expect(JSON.stringify(stored.toJSON())).not.toContain('passwordHash');
    expect(JSON.stringify(stored.toJSON())).not.toContain(stored.passwordHash);
  });

  it('logs in cleanly with httpOnly SameSite=Strict cookie, rejects bad password/unknown email identically, audits login/logout, and rate-limits after 5 failed attempts', async () => {
    const email = 'coord.login@example.com';
    const password = 'SuperSecretPassword!99';
    const user = await createCoordinatorUser({
      name: 'Placement Lead',
      email,
      password,
      role: 'coordinator'
    });

    // Wrong password -> generic 401
    const wrongPwRes = await request(app)
      .post('/api/auth/login')
      .send({ email, password: 'WrongPassword123' });
    expect(wrongPwRes.status).toBe(401);
    expect(wrongPwRes.body.error.message).toBe('Invalid email or password');

    // Unknown email -> identical generic 401
    const unknownEmailRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'nobody@example.com', password: 'WrongPassword123' });
    expect(unknownEmailRes.status).toBe(401);
    expect(unknownEmailRes.body.error.message).toBe('Invalid email or password');

    // Login success -> sets httpOnly SameSite=Strict cookie
    const okRes = await request(app)
      .post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .send({ email, password });
    expect(okRes.status).toBe(200);
    expect(okRes.body.ok).toBe(true);
    expect(okRes.body.user).toMatchObject({
      id: user.id,
      name: 'Placement Lead',
      email,
      role: 'coordinator'
    });
    expect(okRes.body.user.passwordHash).toBeUndefined();
    expect(JSON.stringify(okRes.body)).not.toContain('passwordHash');

    const rawSetCookie = (okRes.headers['set-cookie'] || []).join(';');
    expect(rawSetCookie).toContain('pp_token=');
    expect(rawSetCookie).toMatch(/HttpOnly/i);
    expect(rawSetCookie).toMatch(/SameSite=Strict/i);
    const cookiePair = rawSetCookie.split(';')[0];

    // GET /api/auth/me returns user without passwordHash
    const meRes = await request(app).get('/api/auth/me').set('Cookie', cookiePair);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user).toEqual({
      id: user.id,
      name: 'Placement Lead',
      email,
      role: 'coordinator'
    });

    // Logout clears cookie & logs logout
    const logoutRes = await request(app).post('/api/auth/logout').set('Cookie', cookiePair);
    expect(logoutRes.status).toBe(200);
    expect((logoutRes.headers['set-cookie'] || []).join(';')).toMatch(/pp_token=;/);

    // Rate limit test on separate email: 5 failed attempts allowed (401), 6th -> 429 RATE_LIMITED
    const rateEmail = 'ratelimit.target@example.com';
    await createCoordinatorUser({
      name: 'Rate Target',
      email: rateEmail,
      password,
      role: 'coordinator'
    });
    for (let i = 0; i < 5; i++) {
      const failRes = await request(app)
        .post('/api/auth/login')
        .send({ email: rateEmail, password: 'bad-password' });
      expect(failRes.status).toBe(401);
    }
    const blockedRes = await request(app)
      .post('/api/auth/login')
      .send({ email: rateEmail, password });
    expect(blockedRes.status).toBe(429);
    expect(blockedRes.body.error.code).toBe('RATE_LIMITED');

    // Verify login_succeeded, login_failed (masked email, no password), logout audit events
    const [loginOkAudit, loginFailAudit, logoutAudit] = await Promise.all([
      AuditEvent.findOne({ event: 'login_succeeded', actorId: user.id }).lean(),
      AuditEvent.findOne({ event: 'login_failed' }).lean(),
      AuditEvent.findOne({ event: 'logout', actorId: user.id }).lean()
    ]);
    expect(loginOkAudit).not.toBeNull();
    expect(loginOkAudit.actorRole).toBe('coordinator');
    expect(loginFailAudit).not.toBeNull();
    expect(JSON.stringify(loginFailAudit)).not.toContain(email);
    expect(JSON.stringify(loginFailAudit)).not.toContain('WrongPassword123');
    expect(logoutAudit).not.toBeNull();
  });

  it('returns 401 on protected /api endpoints without cookie while leaving /health accessible', async () => {
    const healthRes = await request(app).get('/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.status).toBe('ok');

    const protectedGets = [
      '/api/auth/me',
      '/api/overview',
      '/api/circulars',
      '/api/runs',
      '/api/approvals',
      '/api/memories',
      '/api/policies'
    ];
    for (const path of protectedGets) {
      const res = await request(app).get(path);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    }

    const trigUnauth = await request(app)
      .post('/api/runs/trigger')
      .send({ circularId: String(cleanCircular._id) });
    expect(trigUnauth.status).toBe(401);
  });

  it('blocks viewer role with 403 on approve, edit, reject, run trigger, and memory writes while allowing read-only GETs', async () => {
    const coord = await createAndLoginUser({
      app,
      email: 'coord.setup@example.com',
      name: 'Coord Setup',
      role: 'coordinator'
    });
    const viewer = await createAndLoginUser({
      app,
      email: 'viewer.user@example.com',
      name: 'Audit Viewer',
      role: 'viewer'
    });

    // Coordinator triggers a run so an approval & memory exist to inspect
    const trigCoord = await request(app)
      .post('/api/runs/trigger')
      .set('Cookie', coord.cookie)
      .send({ circularId: String(cleanCircular._id) });
    expect(trigCoord.status).toBe(200);
    const approvalId = trigCoord.body.approvalId;

    const memRes = await request(app)
      .post('/api/memories')
      .set('Cookie', coord.cookie)
      .send({ scope: 'tone', content: 'Keep greeting formal', confirmed: true });
    expect(memRes.status).toBe(201);
    const memoryId = memRes.body.memory._id;

    // Viewer can read GET endpoints
    const [ovV, runsV, appV, memV] = await Promise.all([
      request(app).get('/api/overview').set('Cookie', viewer.cookie),
      request(app).get('/api/runs').set('Cookie', viewer.cookie),
      request(app).get('/api/approvals?status=all').set('Cookie', viewer.cookie),
      request(app).get('/api/memories?active=all').set('Cookie', viewer.cookie)
    ]);
    expect(ovV.status).toBe(200);
    expect(runsV.status).toBe(200);
    expect(appV.status).toBe(200);
    expect(memV.status).toBe(200);

    // Viewer gets 403 FORBIDDEN on all write actions
    const forbiddenCalls = [
      request(app).post('/api/runs/trigger').set('Cookie', viewer.cookie).send({ circularId: String(cleanCircular._id) }),
      request(app).post(`/api/approvals/${approvalId}/approve`).set('Cookie', viewer.cookie).send({}),
      request(app).post(`/api/approvals/${approvalId}/edit`).set('Cookie', viewer.cookie).send({ subject: 'X', bodyTemplate: 'Y' }),
      request(app).post(`/api/approvals/${approvalId}/reject`).set('Cookie', viewer.cookie).send({ reason: 'No' }),
      request(app).post('/api/memories').set('Cookie', viewer.cookie).send({ scope: 'tone', content: 'Unauthorized write', confirmed: true }),
      request(app).patch(`/api/memories/${memoryId}`).set('Cookie', viewer.cookie).send({ content: 'Updated' }),
      request(app).post(`/api/memories/${memoryId}/deactivate`).set('Cookie', viewer.cookie).send({}),
      request(app).post(`/api/memories/${memoryId}/reactivate`).set('Cookie', viewer.cookie).send({})
    ];

    const responses = await Promise.all(forbiddenCalls);
    for (const r of responses) {
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('FORBIDDEN');
    }
  });

  it('records approvedBy/editedBy/rejectedBy/createdBy user IDs, includes actorId/actorRole on audit events, scopes memories by coordinator ID, and never leaks passwordHash', async () => {
    const coordA = await createAndLoginUser({
      app,
      email: 'coord.alpha@example.com',
      name: 'Coordinator Alpha',
      role: 'coordinator'
    });
    const coordB = await createAndLoginUser({
      app,
      email: 'coord.beta@example.com',
      name: 'Coordinator Beta',
      role: 'coordinator'
    });

    // Trigger run as Coordinator A, edit & approve
    const trigA = await request(app)
      .post('/api/runs/trigger')
      .set('Cookie', coordA.cookie)
      .send({ circularId: String(cleanCircular._id) });
    expect(trigA.status).toBe(200);
    const approvalAId = trigA.body.approvalId;

    const editA = await request(app)
      .post(`/api/approvals/${approvalAId}/edit`)
      .set('Cookie', coordA.cookie)
      .send({
        subject: '[Alpha Edited] Nimbus Drive',
        bodyTemplate: 'Hello {{name}}, edited by Alpha coordinator.'
      });
    expect(editA.status).toBe(200);

    const approveA = await request(app)
      .post(`/api/approvals/${approvalAId}/approve`)
      .set('Cookie', coordA.cookie)
      .send({});
    expect(approveA.status).toBe(200);
    expect(approveA.body.approval.editedBy).toBe(coordA.user.id);
    expect(approveA.body.approval.approvedBy).toBe(coordA.user.id);

    const approvalADoc = await Approval.findById(approvalAId).lean();
    expect(String(approvalADoc.editedBy)).toBe(coordA.user.id);
    expect(String(approvalADoc.approvedBy)).toBe(coordA.user.id);

    // Save Coordinator A scoped memory and verify Coordinator B does not inherit it
    const memSaveRes = await request(app)
      .post('/api/memories')
      .set('Cookie', coordA.cookie)
      .send({
        scope: 'tone',
        content: 'Alpha coordinator signature preference',
        sourceRunId: trigA.body.runId,
        confirmed: true
      });
    expect(memSaveRes.status).toBe(201);
    expect(memSaveRes.body.memory.createdBy).toBe(coordA.user.id);
    expect(memSaveRes.body.memory.coordinatorId).toBe(coordA.user.id);

    // Coordinator A edit memory -> logs memory_edited with actorId
    const memEditRes = await request(app)
      .patch(`/api/memories/${memSaveRes.body.memory._id}`)
      .set('Cookie', coordA.cookie)
      .send({ content: 'Alpha updated signature preference' });
    expect(memEditRes.status).toBe(200);
    expect(memEditRes.body.memory.updatedBy).toBe(coordA.user.id);

    // Coordinator B triggers second run -> Coordinator A's memory must NOT be applied to Coordinator B
    const clean2 = await Circular.create({
      ...getSampleCirculars().find((s) => s.gmailMessageId === 'sample-clean-02-voltgrid'),
      isSample: true,
      status: 'pending'
    });
    const trigB = await request(app)
      .post('/api/runs/trigger')
      .set('Cookie', coordB.cookie)
      .send({ circularId: String(clean2._id) });
    expect(trigB.status).toBe(200);
    const runB = await Run.findById(trigB.body.runId).lean();
    expect(String(runB.coordinatorId)).toBe(coordB.user.id);
    expect(runB.appliedMemoryIds).toHaveLength(0);

    // Coordinator B rejects their approval -> records rejectedBy & audit actorId
    const rejectB = await request(app)
      .post(`/api/approvals/${trigB.body.approvalId}/reject`)
      .set('Cookie', coordB.cookie)
      .send({ reason: 'Closing batch early' });
    expect(rejectB.status).toBe(200);
    expect(rejectB.body.approval.rejectedBy).toBe(coordB.user.id);

    const [editAudit, approveAudit, rejectAudit, memSavedAudit, memEditAudit] = await Promise.all([
      AuditEvent.findOne({ runId: trigA.body.runId, event: 'approval_edited' }).lean(),
      AuditEvent.findOne({ runId: trigA.body.runId, event: 'approval_approved' }).lean(),
      AuditEvent.findOne({ runId: trigB.body.runId, event: 'approval_rejected' }).lean(),
      AuditEvent.findOne({ event: 'memory_saved', actorId: coordA.user.id }).lean(),
      AuditEvent.findOne({ event: 'memory_edited', actorId: coordA.user.id }).lean()
    ]);

    expect(editAudit?.actorId).toBe(coordA.user.id);
    expect(editAudit?.actorRole).toBe('coordinator');
    expect(approveAudit?.actorId).toBe(coordA.user.id);
    expect(approveAudit?.actorRole).toBe('coordinator');
    expect(rejectAudit?.actorId).toBe(coordB.user.id);
    expect(rejectAudit?.actorRole).toBe('coordinator');
    expect(memSavedAudit?.actorId).toBe(coordA.user.id);
    expect(memEditAudit?.actorId).toBe(coordA.user.id);

    // Ensure passwordHash and emails never leak into any AuditEvent
    const allAudits = await AuditEvent.find({}).lean();
    const serializedAudits = JSON.stringify(allAudits);
    expect(serializedAudits).not.toContain('passwordHash');
    expect(serializedAudits).not.toContain('coord.alpha@example.com');
    expect(serializedAudits).not.toContain('coord.beta@example.com');
  });
});
