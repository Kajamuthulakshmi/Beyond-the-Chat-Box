import http from 'node:http';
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
import { executeCircularRun } from '../src/agent/loop.js';
import {
  retrieveRelevantMemories,
  saveMemoryFromCorrection
} from '../src/memory/memoryService.js';
import { generateSyntheticStudents, getSampleCirculars } from '../src/scripts/sampleData.js';
import { createAndLoginUser } from './helpers/authHelper.js';

let mongoServer;
let server;
let baseUrl;
let nimbusCircular;
let voltgridCircular;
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

async function apiFetch(pathname, options = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(authCookie ? { Cookie: authCookie } : {}),
      ...(options.headers || {})
    }
  });
  const json = await res.json();
  return { status: res.status, json };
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

  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

beforeEach(async () => {
  await cleanCollections();
  await Student.insertMany(generateSyntheticStudents('pilot.test@example.com'));
  const samples = getSampleCirculars();
  nimbusCircular = await Circular.create({
    ...samples.find((s) => s.gmailMessageId === 'sample-clean-01-nimbus'),
    isSample: true,
    status: 'pending'
  });
  voltgridCircular = await Circular.create({
    ...samples.find((s) => s.gmailMessageId === 'sample-clean-02-voltgrid'),
    isSample: true,
    status: 'pending'
  });
  const auth = await createAndLoginUser({
    baseUrl,
    email: 'coord.phase8@example.com',
    name: 'Phase 8 Coordinator'
  });
  authCookie = auth.cookie;
});

afterAll(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (mongoose.connection.readyState === 1) {
    await cleanCollections();
  }
  await disconnectDB();
  if (mongoServer) {
    await mongoServer.stop();
  }
});

describe('Phase 8: Long-Term Scoped Memory', () => {
  it('saves coordinator correction ONLY after explicit confirmation and masks any accidental PII', async () => {
    const unconfirmed = await apiFetch('/api/memories', {
      method: 'POST',
      body: JSON.stringify({
        scope: 'tone',
        content: 'Always ask students to carry college ID and resume.',
        confirmed: false
      })
    });
    expect(unconfirmed.status).toBe(400);
    expect(unconfirmed.json.error.code).toBe('CONFIRMATION_REQUIRED');
    expect(await Memory.countDocuments()).toBe(0);

    const confirmed = await apiFetch('/api/memories', {
      method: 'POST',
      body: JSON.stringify({
        scope: 'tone',
        content: 'Remind students to bring ID; contact placement.lead+test@example.com or 9876543210 if blocked.',
        confirmed: true
      })
    });
    expect(confirmed.status).toBe(201);
    expect(confirmed.json.saved).toBe(true);
    expect(confirmed.json.memory.content).not.toContain('9876543210');
    expect(confirmed.json.memory.content).not.toContain('placement.lead+test@example.com');
  });

  it('retrieves memories by scope and keywords, isolates unrelated companies, and skips inactive memories', async () => {
    await saveMemoryFromCorrection({
      scope: 'company_rule',
      company: 'Nimbus Cloud Systems',
      content: 'Nimbus prefers direct coding link at top of email.',
      confirmed: true
    });
    const inactiveMem = await saveMemoryFromCorrection({
      scope: 'global',
      content: 'Deprecated rule that must not apply.',
      confirmed: true
    });
    const keywordMem = await saveMemoryFromCorrection({
      scope: 'branch_normalization',
      keywords: ['embedded', 'vlsi'],
      content: 'Include ECE core embedded specialization students.',
      confirmed: true
    });

    await apiFetch(`/api/memories/${inactiveMem.memory._id}/deactivate`, { method: 'POST' });

    // Query for VoltGrid Systems (must NOT receive Nimbus Cloud Systems rule or inactive rule!)
    const voltMatches = await retrieveRelevantMemories({
      company: 'VoltGrid Systems',
      circular: voltgridCircular
    });
    expect(voltMatches.some((m) => m.content.includes('Nimbus prefers'))).toBe(false);
    expect(voltMatches.some((m) => m.content.includes('Deprecated rule'))).toBe(false);

    // Query with embedded keyword hits keywordMem
    const keywordMatches = await retrieveRelevantMemories({
      company: 'SiliconForge',
      circular: { subject: 'VLSI and Embedded Systems Drive', rawText: 'Hiring VLSI interns' }
    });
    expect(keywordMatches.some((m) => String(m._id) === keywordMem.memory._id)).toBe(true);
    expect(keywordMatches[0].matchReason).toContain('keywords=[embedded, vlsi]');
  });

  it('saves correction in Run 1, applies it in Run 2, logs memory_applied in AuditEvent, and never bypasses approval/eligibility', async () => {
    // 1. Run 1: Nimbus Cloud Systems
    const run1Res = await executeCircularRun({
      circularId: nimbusCircular._id,
      mode: 'mock',
      llmOptions: { llmMode: 'mock' }
    });
    expect(run1Res.status).toBe('awaiting_approval');
    const approval1Id = String(run1Res.approval._id);

    // Coordinator edits Run 1 email -> prompted "Remember this for future circulars?"
    const editRes = await apiFetch(`/api/approvals/${approval1Id}/edit`, {
      method: 'POST',
      body: JSON.stringify({
        subject: '[PlacementPilot] Nimbus Cloud Systems - Reminder',
        bodyTemplate: 'Dear {{name}} ({{rollNo}}),\nPlease bring 2 printed copies of your resume and college ID card.',
        actorId: 'coordinator-ui'
      })
    });
    expect(editRes.json.askRememberMemory).toBe(true);
    expect(editRes.json.rememberPrompt).toBe('Remember this for future circulars?');

    // Coordinator confirms saving global/tone correction linked to Run 1
    const savedMem = await apiFetch('/api/memories', {
      method: 'POST',
      body: JSON.stringify({
        scope: 'tone',
        content: 'Please bring 2 printed copies of your resume and college ID card.',
        sourceRunId: String(run1Res.run._id),
        confirmed: true
      })
    });
    expect(savedMem.status).toBe(201);
    const memId = savedMem.json.memory._id;

    // Approve & complete Run 1
    await apiFetch(`/api/approvals/${approval1Id}/approve`, {
      method: 'POST',
      body: JSON.stringify({ actorId: 'coordinator-ui' })
    });

    // 2. Run 2: VoltGrid Systems automatically retrieves and applies Run 1's memory
    const run2Res = await executeCircularRun({
      circularId: voltgridCircular._id,
      mode: 'mock',
      llmOptions: { llmMode: 'mock' }
    });

    // Security invariant: memory NEVER bypasses human approval or deterministic eligibility
    expect(run2Res.status).toBe('awaiting_approval');
    const run2 = await Run.findById(run2Res.run._id).lean();
    expect(run2.appliedMemoryIds.map(String)).toContain(memId);
    expect(run2.eligibilitySummary.eligibleCount).toBe(24); // deterministic VoltGrid eligible count unchanged

    // Run 2's planned email body incorporates the remembered coordinator guidance
    const sendStep = run2.plan.find((s) => s.toolName === 'gmail.sendEmail');
    expect(sendStep.args.bodyTemplate).toContain('2 printed copies of your resume and college ID card');

    // AuditEvent "memory_applied" references exact memoryId, scope, sourceRunId, currentRunId
    const memAudit = await AuditEvent.findOne({
      runId: run2._id,
      event: 'memory_applied'
    }).lean();
    expect(memAudit).not.toBeNull();
    expect(memAudit.maskedResult).toMatchObject({
      memoryId: memId,
      scope: 'tone',
      sourceRunId: String(run1Res.run._id),
      currentRunId: String(run2._id)
    });
    expect(memAudit.maskedResult.explanation).toContain('scope=tone');
  });

  it('supports listing, viewing details with audit history, editing, deactivating, and reactivating memories via REST', async () => {
    const createRes = await apiFetch('/api/memories', {
      method: 'POST',
      body: JSON.stringify({
        scope: 'global',
        content: 'Always mention reporting time in IST.',
        confirmed: true
      })
    });
    const memoryId = createRes.json.memory._id;

    const listRes = await apiFetch('/api/memories?active=true');
    expect(listRes.json.memories.some((m) => m._id === memoryId)).toBe(true);

    const detailRes = await apiFetch(`/api/memories/${memoryId}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.json.memory.content).toContain('reporting time in IST');

    const patchRes = await apiFetch(`/api/memories/${memoryId}`, {
      method: 'PATCH',
      body: JSON.stringify({ content: 'Always mention reporting time in IST (+05:30).' })
    });
    expect(patchRes.status).toBe(200);
    expect(patchRes.json.memory.content).toContain('+05:30');

    const deactRes = await apiFetch(`/api/memories/${memoryId}/deactivate`, { method: 'POST' });
    expect(deactRes.json.memory.active).toBe(false);

    const reactRes = await apiFetch(`/api/memories/${memoryId}/reactivate`, { method: 'POST' });
    expect(reactRes.json.memory.active).toBe(true);
  });
});
