import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { assertTestDatabase, connectDB, disconnectDB } from '../src/config/db.js';
import {
  Approval,
  AuditEvent,
  Circular,
  Memory,
  Metric,
  MockOutbox,
  Run,
  Student,
  ToolExecution
} from '../src/models/index.js';
import { getMockLlmResponse } from '../src/agent/llmFixtures.js';
import { planActions } from '../src/agent/llm.js';
import { generatePlan, getToolCatalogForPlanner } from '../src/agent/planner.js';
import { buildPlanPrompt } from '../src/agent/prompts.js';
import { validatePlan } from '../src/agent/planValidator.js';
import {
  acquireRunLock,
  executeCircularRun,
  releaseRunLock,
  resumePendingRuns,
  resumeRun
} from '../src/agent/loop.js';
import { getSampleCirculars, generateSyntheticStudents } from '../src/scripts/sampleData.js';
import { computeApprovalPayloadHash } from '../src/services/payloadHash.js';

let mongoServer;
let cleanCircular;
let ambiguousCircular;
let seededStudents;

async function cleanCollections() {
  assertTestDatabase(mongoose.connection.name);
  await Promise.all([
    Run.deleteMany({}),
    AuditEvent.deleteMany({}),
    Approval.deleteMany({}),
    Memory.deleteMany({}),
    Metric.deleteMany({}),
    Circular.deleteMany({}),
    Student.deleteMany({}),
    ToolExecution.deleteMany({}),
    MockOutbox.deleteMany({})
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
});

beforeEach(async () => {
  await cleanCollections();
  seededStudents = generateSyntheticStudents('pilot.test@example.com');
  await Student.insertMany(seededStudents);

  const samples = getSampleCirculars();
  const cleanSample = samples.find((s) => s.gmailMessageId === 'sample-clean-01-nimbus');
  const ambSample = samples.find((s) => s.gmailMessageId === 'sample-ambiguous-12-zenith');

  cleanCircular = await Circular.create({ ...cleanSample, isSample: true, status: 'pending' });
  ambiguousCircular = await Circular.create({ ...ambSample, isSample: true, status: 'pending' });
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

describe('Phase 5: Planner, Plan Validator, Custom Agent Loop, and Resume After Restart', () => {
  it('generates a valid deterministic plan and hydrates eligible recipients without leaking PII to LLM', async () => {
    const eligibleStudents = seededStudents.slice(0, 3);
    const rules = {
      company: 'NimbusTech',
      role: 'Software Engineer',
      ctc: '12 LPA',
      eligibleBranches: ['CSE', 'IT'],
      eligibleBatches: [2027],
      registrationDeadline: '2026-12-20T18:00:00+05:30',
      testDate: '2026-12-22',
      registrationLink: 'https://nimbus.example.com/apply',
      location: 'Bengaluru'
    };

    const planRes = await generatePlan({
      circular: cleanCircular,
      extractedRules: rules,
      eligibilitySummary: { totalStudents: 60, eligibleCount: 3 },
      eligibleStudents,
      llmOptions: { llmMode: 'mock' }
    });

    expect(planRes.ok).toBe(true);
    expect(planRes.data.steps.length).toBeGreaterThanOrEqual(4);
    expect(planRes.data.steps.some((s) => s.toolName === 'gmail.sendEmail' && s.requiresApproval === true)).toBe(
      true
    );

    const validation = await validatePlan({
      plan: planRes.data,
      eligibleStudents
    });
    expect(validation.ok).toBe(true);
  });

  it('rejects unknown tools, invalid arguments, and unapproved or forged external_send plans', async () => {
    const run = await Run.create({ circularId: cleanCircular._id, status: 'planning' });
    const eligibleStudents = seededStudents.slice(0, 2);

    // 1. Unknown tool rejected
    const unknownRes = await validatePlan({
      runId: run._id,
      plan: {
        trackerTabName: 'Nimbus-2027',
        rationale: 'Attempt unknown tool.',
        steps: [
          {
            stepId: 'step-0',
            stepIndex: 0,
            toolName: 'shell.exec',
            args: { cmd: 'ls' },
            rationale: 'Malicious step',
            requiresApproval: false
          }
        ]
      },
      eligibleStudents
    });
    expect(unknownRes.ok).toBe(false);
    expect(unknownRes.error.code).toBe('TOOL_NOT_FOUND');

    // 2. Invalid schema rejected
    const invalidArgsRes = await validatePlan({
      runId: run._id,
      plan: {
        trackerTabName: 'Nimbus-2027',
        rationale: 'Invalid tool args.',
        steps: [
          {
            stepId: 'step-0',
            stepIndex: 0,
            toolName: 'telegram.notifyCoordinator',
            args: { message: 'Hi', chatId: 'attacker-999' },
            rationale: 'Injected chatId',
            requiresApproval: false
          }
        ]
      },
      eligibleStudents
    });
    expect(invalidArgsRes.ok).toBe(false);
    expect(invalidArgsRes.error.code).toBe('VALIDATION_FAILED');

    // 3. external_send without requiresApproval rejected
    const bypassApprovalRes = await validatePlan({
      runId: run._id,
      plan: {
        trackerTabName: 'Nimbus-2027',
        rationale: 'Bypass approval.',
        steps: [
          {
            stepId: 'step-0',
            stepIndex: 0,
            toolName: 'gmail.sendEmail',
            args: {
              subject: 'Test',
              bodyTemplate: 'Hello {{name}}',
              recipients: [
                {
                  rollNo: eligibleStudents[0].rollNo,
                  name: eligibleStudents[0].name,
                  email: eligibleStudents[0].email
                }
              ]
            },
            rationale: 'Attempt send without approval flag',
            requiresApproval: false
          }
        ]
      },
      eligibleStudents
    });
    expect(bypassApprovalRes.ok).toBe(false);
    expect(bypassApprovalRes.error.code).toBe('APPROVAL_REQUIRED');

    // 4. Forged non-eligible recipient rejected
    const forgedRecipientRes = await validatePlan({
      runId: run._id,
      plan: {
        trackerTabName: 'Nimbus-2027',
        rationale: 'Forged recipient.',
        steps: [
          {
            stepId: 'step-0',
            stepIndex: 0,
            toolName: 'gmail.sendEmail',
            args: {
              subject: 'Test',
              bodyTemplate: 'Hello {{name}}',
              recipients: [{ rollNo: '99BAD001', name: 'Evil', email: 'evil@attacker.example.com' }]
            },
            rationale: 'Send to attacker',
            requiresApproval: true
          }
        ]
      },
      eligibleStudents
    });
    expect(forgedRecipientRes.ok).toBe(false);
    expect(forgedRecipientRes.error.code).toBe('RECIPIENT_NOT_ALLOWED');

    const rejectedAudits = await AuditEvent.find({ runId: run._id, event: 'plan_rejected' }).lean();
    expect(rejectedAudits).toHaveLength(4);
  });

  it('executes a full clean circular in mock mode, pauses before external_send, and completes after approval with audit trail', async () => {
    const startRes = await executeCircularRun({
      circularId: cleanCircular._id,
      mode: 'mock',
      llmOptions: { llmMode: 'mock' }
    });

    expect(startRes.ok).toBe(true);
    expect(startRes.status).toBe('awaiting_approval');
    expect(startRes.approval).toBeTruthy();

    const pausedRun = await Run.findById(startRes.run._id).lean();
    expect(pausedRun.status).toBe('awaiting_approval');
    expect(pausedRun.eligibilitySummary.eligibleCount).toBe(6);
    expect(pausedRun.plan.length).toBe(4);
    expect(pausedRun.plan.slice(0, 3).every((s) => s.status === 'completed')).toBe(true);
    expect(pausedRun.plan[3].toolName).toBe('gmail.sendEmail');
    expect(pausedRun.plan[3].status).toBe('awaiting_approval');

    // No email sent yet while awaiting approval
    expect(await MockOutbox.countDocuments({ runId: pausedRun._id, tool: 'gmail.sendEmail' })).toBe(0);
    // Telegram notification generated for approval
    expect(
      await MockOutbox.countDocuments({ runId: pausedRun._id, tool: 'telegram.notifyCoordinator' })
    ).toBe(1);

    // Approve the pending approval
    const approval = await Approval.findById(startRes.approval._id);
    const payload = approval.originalPayload;
    const approvedHash = computeApprovalPayloadHash({
      runId: pausedRun._id,
      stepId: approval.stepId,
      toolName: approval.toolName,
      subject: payload.subject,
      bodyTemplate: payload.bodyTemplate,
      recipients: payload.recipients
    });
    approval.status = 'approved';
    approval.approvedPayloadHash = approvedHash;
    approval.decidedAt = new Date();
    await approval.save();

    const finishRes = await resumeRun(pausedRun._id, {
      mode: 'mock',
      llmOptions: { llmMode: 'mock' }
    });

    expect(finishRes.ok).toBe(true);
    expect(finishRes.status).toBe('completed');

    const completedRun = await Run.findById(pausedRun._id).lean();
    expect(completedRun.status).toBe('completed');
    expect(completedRun.plan.every((s) => s.status === 'completed')).toBe(true);
    expect(completedRun.sentRecipientKeys).toHaveLength(6);

    const outboxEmails = await MockOutbox.find({ runId: pausedRun._id, tool: 'gmail.sendEmail' }).lean();
    expect(outboxEmails).toHaveLength(1);
    expect(outboxEmails[0].maskedPayload.recipientCount).toBe(6);

    // Verify full audit event sequence & state transitions
    const audits = await AuditEvent.find({ runId: pausedRun._id }).sort({ timestamp: 1, _id: 1 }).lean();
    const stateTransitions = audits
      .filter((a) => a.event === 'run_state_changed')
      .map((a) => `${a.maskedResult.from}->${a.maskedResult.to}`);

    expect(stateTransitions).toEqual([
      'queued->understanding',
      'understanding->planning',
      'planning->executing',
      'executing->awaiting_approval',
      'awaiting_approval->executing',
      'executing->completed'
    ]);
    expect(audits.some((a) => a.event === 'plan_created')).toBe(true);
    expect(audits.some((a) => a.event === 'approval_requested')).toBe(true);
    expect(audits.filter((a) => a.event === 'tool_call_succeeded').length).toBeGreaterThanOrEqual(6);
  });

  it('transitions ambiguous circulars cleanly to needs_clarification without running write/send steps', async () => {
    const res = await executeCircularRun({
      circularId: ambiguousCircular._id,
      mode: 'mock',
      llmOptions: { llmMode: 'mock' }
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe('needs_clarification');
    const savedRun = await Run.findById(res.run._id).lean();
    expect(savedRun.clarificationReason).toBeTruthy();
    expect(savedRun.plan).toEqual([]);
    expect(await MockOutbox.countDocuments({ runId: savedRun._id, tool: 'gmail.sendEmail' })).toBe(0);
  });

  it('resumes safely after a simulated mid-run restart without duplicating completed steps and respects worker locks', async () => {
    // Run and simulate crash right after step 0 (sheets.createTrackerTab) completes
    const midCrash = await executeCircularRun({
      circularId: cleanCircular._id,
      mode: 'mock',
      llmOptions: { llmMode: 'mock' },
      stopAfterStepIndex: 0
    });

    expect(midCrash.simulatedRestartPause).toBe(true);
    const interruptedRun = await Run.findById(midCrash.run._id).lean();
    expect(interruptedRun.status).toBe('executing');
    expect(interruptedRun.currentStepIndex).toBe(1);
    expect(interruptedRun.plan[0].status).toBe('completed');
    expect(interruptedRun.plan[1].status).toBe('pending');
    expect(
      await MockOutbox.countDocuments({ runId: interruptedRun._id, tool: 'sheets.createTrackerTab' })
    ).toBe(1);

    // Concurrency test: locking prevents two simultaneous workers from running the same run
    const lock1 = await acquireRunLock(interruptedRun._id, 'worker-A', 60000);
    expect(lock1).not.toBeNull();
    const concurrentAttempt = await executeCircularRun({
      runId: interruptedRun._id,
      workerId: 'worker-B',
      mode: 'mock',
      llmOptions: { llmMode: 'mock' }
    });
    expect(concurrentAttempt.ok).toBe(false);
    expect(concurrentAttempt.locked).toBe(true);
    expect(concurrentAttempt.error.code).toBe('RUN_LOCKED');
    await releaseRunLock(interruptedRun._id, 'worker-A');

    // Simulate restart recovery
    const resumedList = await resumePendingRuns({
      mode: 'mock',
      llmOptions: { llmMode: 'mock' }
    });
    expect(resumedList).toHaveLength(1);
    expect(resumedList[0].status).toBe('awaiting_approval');

    // Step 0 must STILL have executed only once!
    expect(
      await MockOutbox.countDocuments({ runId: interruptedRun._id, tool: 'sheets.createTrackerTab' })
    ).toBe(1);
    // Steps 1 and 2 executed during resume
    expect(
      await MockOutbox.countDocuments({ runId: interruptedRun._id, tool: 'sheets.appendTrackerRows' })
    ).toBe(1);
    expect(
      await MockOutbox.countDocuments({ runId: interruptedRun._id, tool: 'calendar.createEvent' })
    ).toBe(1);
  });

  it('stops cleanly and marks run failed if a tool step fails (never silently continues)', async () => {
    const startPause = await executeCircularRun({
      circularId: cleanCircular._id,
      mode: 'mock',
      llmOptions: { llmMode: 'mock' },
      stopAfterStepIndex: 0
    });
    expect(startPause.simulatedRestartPause).toBe(true);

    // Resume with strict maxStepsPerRun: 2 (read-students + step-0 + read-students-resume = 3 started -> step 1 blocked!)
    const res = await resumeRun(startPause.run._id, {
      mode: 'mock',
      llmOptions: { llmMode: 'mock' },
      gatewayOptions: { maxStepsPerRun: 2 }
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    const failedRun = await Run.findById(res.run._id).lean();
    expect(failedRun.status).toBe('failed');
    expect(failedRun.plan[0].status).toBe('completed');
    expect(failedRun.plan[1].status).toBe('failed');
    // Remaining steps after failed step stayed pending (never executed)
    expect(failedRun.plan[2].status).toBe('pending');
    expect(failedRun.plan[3].status).toBe('pending');
    expect(await MockOutbox.countDocuments({ runId: failedRun._id, tool: 'gmail.sendEmail' })).toBe(0);
  });

  it('never leaks any seeded student email, rollNo, or name into the planner prompt or llm_call audit events', async () => {
    const startRes = await executeCircularRun({
      circularId: cleanCircular._id,
      mode: 'mock',
      llmOptions: { llmMode: 'mock' }
    });
    expect(startRes.ok).toBe(true);

    // Build exact planner prompt used for this run
    const plannerPrompt = buildPlanPrompt({
      circular: cleanCircular,
      extractedRules: startRes.run.extractedRules,
      eligibilitySummary: startRes.run.eligibilitySummary,
      toolCatalog: getToolCatalogForPlanner(),
      memories: []
    });

    // Capture prompt passed into planActions generateFn
    let capturedPrompt = '';
    const captureGen = async ({ prompt }) => {
      capturedPrompt = prompt;
      return {
        text: JSON.stringify(
          getMockLlmResponse({
            purpose: 'planActions',
            subject: cleanCircular.subject,
            rawText: cleanCircular.rawText,
            extractedRules: startRes.run.extractedRules,
            eligibilitySummary: startRes.run.eligibilitySummary,
            memories: []
          })
        )
      };
    };

    const llmRes = await planActions({
      runId: startRes.run._id,
      stepId: 'privacy-check',
      circular: cleanCircular,
      extractedRules: startRes.run.extractedRules,
      eligibilitySummary: startRes.run.eligibilitySummary,
      toolCatalog: getToolCatalogForPlanner(),
      memories: [],
      llmMode: 'live',
      apiKey: 'fake-test-key',
      generateFn: captureGen
    });
    expect(llmRes.ok).toBe(true);

    const llmAudits = await AuditEvent.find({ runId: startRes.run._id, event: 'llm_call' }).lean();
    expect(llmAudits.length).toBeGreaterThanOrEqual(4);
    const serializedAudits = JSON.stringify(llmAudits).toLowerCase();
    const promptLower = plannerPrompt.toLowerCase();
    const capturedLower = capturedPrompt.toLowerCase();

    for (const student of seededStudents) {
      expect(promptLower).not.toContain(student.email.toLowerCase());
      expect(promptLower).not.toContain(student.rollNo.toLowerCase());
      expect(promptLower).not.toContain(student.name.toLowerCase());

      expect(capturedLower).not.toContain(student.email.toLowerCase());
      expect(capturedLower).not.toContain(student.rollNo.toLowerCase());
      expect(capturedLower).not.toContain(student.name.toLowerCase());

      expect(serializedAudits).not.toContain(student.email.toLowerCase());
      expect(serializedAudits).not.toContain(student.rollNo.toLowerCase());
      expect(serializedAudits).not.toContain(student.name.toLowerCase());
    }
  });

  it('resumePendingRuns skips completed, cancelled, failed, needs_clarification, and pending awaiting_approval runs without re-sending emails', async () => {
    // 1. Start and approve + complete a run cleanly
    const startRes = await executeCircularRun({
      circularId: cleanCircular._id,
      mode: 'mock',
      llmOptions: { llmMode: 'mock' }
    });
    const approval = await Approval.findById(startRes.approval._id);
    const payload = approval.originalPayload;
    approval.status = 'approved';
    approval.approvedPayloadHash = computeApprovalPayloadHash({
      runId: startRes.run._id,
      stepId: approval.stepId,
      toolName: approval.toolName,
      subject: payload.subject,
      bodyTemplate: payload.bodyTemplate,
      recipients: payload.recipients
    });
    await approval.save();

    await resumeRun(startRes.run._id, { mode: 'mock', llmOptions: { llmMode: 'mock' } });
    expect(await MockOutbox.countDocuments({ runId: startRes.run._id, tool: 'gmail.sendEmail' })).toBe(1);

    // 2. Create terminal runs + pending awaiting_approval run
    const cancelledRun = await Run.create({ circularId: cleanCircular._id, status: 'cancelled' });
    const failedRun = await Run.create({ circularId: cleanCircular._id, status: 'failed' });
    const clarifyRun = await Run.create({ circularId: ambiguousCircular._id, status: 'needs_clarification' });

    const pendingCircular = await Circular.create({
      ...cleanCircular.toObject(),
      _id: undefined,
      gmailMessageId: 'pending-approval-stay-paused',
      isSample: false
    });
    const pausedRes = await executeCircularRun({
      circularId: pendingCircular._id,
      mode: 'mock',
      llmOptions: { llmMode: 'mock' }
    });
    expect(pausedRes.status).toBe('awaiting_approval');

    // Run startup recovery repeatedly
    const recovered1 = await resumePendingRuns({ mode: 'mock', llmOptions: { llmMode: 'mock' } });
    const recovered2 = await resumePendingRuns({ mode: 'mock', llmOptions: { llmMode: 'mock' } });

    expect(recovered1).toEqual([]);
    expect(recovered2).toEqual([]);

    // Confirm no terminal run was touched and emails were NEVER re-sent
    expect((await Run.findById(startRes.run._id).lean()).status).toBe('completed');
    expect((await Run.findById(cancelledRun._id).lean()).status).toBe('cancelled');
    expect((await Run.findById(failedRun._id).lean()).status).toBe('failed');
    expect((await Run.findById(clarifyRun._id).lean()).status).toBe('needs_clarification');
    expect((await Run.findById(pausedRes.run._id).lean()).status).toBe('awaiting_approval');
    expect(await MockOutbox.countDocuments({ tool: 'gmail.sendEmail' })).toBe(1);
  });
});
