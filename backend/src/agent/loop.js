import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { Approval, Circular, Metric, Run } from '../models/index.js';
import { evaluateAll } from '../engine/eligibility.js';
import { recordAppliedMemories, retrieveRelevantMemories } from '../memory/memoryService.js';
import { recordAuditEvent } from '../services/audit.js';
import {
  createApprovalRequest,
  formatApprovalNotificationText
} from '../services/approvalService.js';
import { maskPii } from '../services/piiMasker.js';
import { inspectCircularWithShield } from '../safety/shield.js';
import { executeTool } from '../tools/gateway.js';
import { getToolDefinition } from '../tools/registry.js';
import { classifyCircular, extractCircularRules } from './llm.js';
import { generatePlan } from './planner.js';
import { validatePlan } from './planValidator.js';

function createWorkerId(prefix = 'worker') {
  return `${prefix}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
}

export async function transitionRunState(
  run,
  nextStatus,
  { rationale = '', phase = 'system', actor = 'agent-loop', extra = {} } = {}
) {
  const previousStatus = run.status;
  run.status = nextStatus;
  Object.assign(run, extra);
  await run.save();

  await recordAuditEvent({
    runId: run._id,
    stepId: String(run.currentStepIndex ?? 0),
    event: 'run_state_changed',
    phase,
    toolName: 'agent.stateMachine',
    status: nextStatus === 'failed' ? 'failed' : nextStatus === 'completed' ? 'succeeded' : 'info',
    actor,
    rationale: rationale || `Run transitioned from ${previousStatus} to ${nextStatus}.`,
    result: { from: previousStatus, to: nextStatus }
  });

  return run;
}

/**
 * Atomically claim an exclusive concurrency lease on a Run document so two
 * workers cannot execute the same run simultaneously.
 */
export async function acquireRunLock(runId, workerId, lockTtlMs = env.RUN_LOCK_TTL_MS) {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + lockTtlMs);

  return Run.findOneAndUpdate(
    {
      _id: runId,
      $or: [
        { lockOwner: null },
        { lockOwner: '' },
        { lockExpiresAt: { $lte: now } },
        { lockExpiresAt: null }
      ]
    },
    {
      $set: {
        lockOwner: workerId,
        lockedAt: now,
        lockExpiresAt: expiresAt
      }
    },
    { new: true }
  );
}

export async function renewRunLock(runId, workerId, lockTtlMs = env.RUN_LOCK_TTL_MS) {
  const now = new Date();
  return Run.updateOne(
    { _id: runId, lockOwner: workerId },
    { $set: { lockExpiresAt: new Date(now.getTime() + lockTtlMs) } }
  );
}

export async function releaseRunLock(runId, workerId) {
  return Run.updateOne(
    { _id: runId, lockOwner: workerId },
    { $set: { lockOwner: null, lockedAt: null, lockExpiresAt: null } }
  );
}

// Memory retrieval & application audit recording are handled by src/memory/memoryService.js

async function recordRunMetrics({ completed = false, flagged = false, studentsReached = 0, durationMs = 0 }) {
  try {
    const dateKey = new Date().toISOString().slice(0, 10);
    await Metric.findOneAndUpdate(
      { dateKey },
      {
        $inc: {
          totalRuns: 1,
          completedRuns: completed ? 1 : 0,
          flaggedRuns: flagged ? 1 : 0,
          studentsReached,
          estimatedMinutesSaved: completed ? 25 : 0
        },
        $set: { avgRunDurationMs: durationMs }
      },
      { upsert: true }
    );
  } catch (err) {
    logger.warn({ errMessage: err.message }, 'Failed to update daily Metric record');
  }
}

/**
 * Execute or resume an autonomous placement-circular run:
 * Understand -> Plan -> Validate -> Execute -> Observe -> Continue.
 *
 * All external tool calls pass strictly through executeTool() in tools/gateway.js.
 * State and completed steps are persisted in MongoDB so server restarts resume
 * safely without duplicating already-completed actions.
 */
export async function executeCircularRun({
  circularId,
  runId = null,
  coordinatorId = null,
  mode = env.TOOL_MODE,
  workerId = createWorkerId(),
  lockTtlMs = env.RUN_LOCK_TTL_MS,
  llmOptions = {},
  gatewayOptions = {},
  planGenerator = generatePlan,
  memoryRetriever = retrieveRelevantMemories,
  stopAfterStepIndex = null // optional test hook to simulate a mid-run crash cleanly
} = {}) {
  let runDoc = null;

  if (runId) {
    runDoc = await Run.findById(runId);
    if (!runDoc) {
      return { ok: false, error: { code: 'NOT_FOUND', message: `Run ${runId} not found` } };
    }
    circularId = runDoc.circularId;
  } else {
    if (!circularId || !mongoose.Types.ObjectId.isValid(String(circularId))) {
      return { ok: false, error: { code: 'VALIDATION_FAILED', message: 'Valid circularId is required' } };
    }
    runDoc = await Run.create({
      circularId,
      coordinatorId:
        coordinatorId && mongoose.Types.ObjectId.isValid(String(coordinatorId))
          ? coordinatorId
          : null,
      status: 'queued',
      mode: mode === 'live' ? 'live' : 'mock',
      startedAt: new Date()
    });
  }

  // Acquire exclusive worker lease before touching state
  const lockedRun = await acquireRunLock(runDoc._id, workerId, lockTtlMs);
  if (!lockedRun) {
    return {
      ok: false,
      locked: true,
      error: {
        code: 'RUN_LOCKED',
        message: `Run ${runDoc._id} is currently locked by another worker`
      }
    };
  }
  runDoc = lockedRun;

  if (['completed', 'cancelled', 'failed', 'needs_clarification'].includes(runDoc.status)) {
    await releaseRunLock(runDoc._id, workerId);
    return { ok: true, status: runDoc.status, run: runDoc };
  }

  const resolvedGatewayOpts = {
    toolMode: mode,
    ...gatewayOptions
  };

  try {
    let circular = await Circular.findById(runDoc.circularId).lean();
    if (!circular) {
      await transitionRunState(runDoc, 'failed', {
        phase: 'system',
        actor: workerId,
        rationale: `Circular ${runDoc.circularId} not found.`,
        extra: { error: `Circular ${runDoc.circularId} not found` }
      });
      return { ok: false, status: 'failed', run: runDoc, error: { code: 'NOT_FOUND', message: runDoc.error } };
    }

    let rules = runDoc.extractedRules;
    let eligibleStudents = [];

    // =====================================================
    // STAGE 1: UNDERSTAND (skip if already extracted on resume)
    // =====================================================
    const hasUnderstanding = Boolean(rules && runDoc.eligibilitySummary?.totalStudents > 0);
    if (!hasUnderstanding) {
      await transitionRunState(runDoc, 'understanding', {
        phase: 'extract',
        actor: workerId,
        rationale: 'Classifying circular, extracting eligibility rules, and running deterministic matching.'
      });

      // If circular lacks rawText, fetch it via gateway gmail.getMessage
      if (!circular.rawText) {
        const msgRes = await executeTool({
          runId: runDoc._id,
          stepId: 'fetch-circular',
          toolName: 'gmail.getMessage',
          args: { gmailMessageId: circular.gmailMessageId },
          actor: workerId,
          ...resolvedGatewayOpts
        });
        if (!msgRes.ok) {
          await transitionRunState(runDoc, 'failed', {
            phase: 'extract',
            actor: workerId,
            rationale: msgRes.error.message,
            extra: { error: msgRes.error.message }
          });
          return { ok: false, status: 'failed', run: runDoc, error: msgRes.error };
        }
        circular = { ...circular, ...msgRes.data };
      }

      // Layer 1 + Layer 2 Shield inspection BEFORE any extraction/planning/write tools
      const shieldResult = await inspectCircularWithShield({
        runId: runDoc._id,
        circular,
        llmOptions
      });
      runDoc.shieldResult = {
        suspicious: shieldResult.suspicious,
        reason: shieldResult.reason,
        regexHits: shieldResult.regexHits
      };

      if (shieldResult.suspicious) {
        await recordAuditEvent({
          runId: runDoc._id,
          stepId: 'shield',
          event: 'shield_flagged',
          phase: 'shield',
          toolName: 'shield.inspector',
          riskLevel: 'none',
          status: 'blocked',
          actor: workerId,
          rationale: shieldResult.reason,
          result: {
            suspicious: true,
            layer: shieldResult.layer,
            regexHits: shieldResult.regexHits,
            reason: shieldResult.reason
          }
        });
        await transitionRunState(runDoc, 'needs_clarification', {
          phase: 'shield',
          actor: workerId,
          rationale: `Shield blocked circular before extraction (${shieldResult.layer}): ${shieldResult.reason}`,
          extra: { clarificationReason: `Shield flagged potential prompt injection (${shieldResult.layer}): ${shieldResult.reason}` }
        });
        await Circular.updateOne({ _id: circular._id }, { $set: { status: 'flagged' } });
        await executeTool({
          runId: runDoc._id,
          stepId: 'notify-shield',
          toolName: 'telegram.notifyCoordinator',
          args: {
            message: `Shield flagged circular "${circular.subject}" (${shieldResult.layer}): ${shieldResult.reason.slice(0, 350)}`,
            severity: 'warning'
          },
          actor: workerId,
          ...resolvedGatewayOpts
        });
        await recordRunMetrics({ flagged: true });
        return { ok: true, status: 'needs_clarification', run: runDoc, shieldResult };
      }

      const clsRes = await classifyCircular({
        runId: runDoc._id,
        stepId: 'understand-classify',
        subject: circular.subject,
        rawText: circular.rawText,
        pdfText: circular.pdfText || '',
        ...llmOptions
      });

      if (!clsRes.ok) {
        await transitionRunState(runDoc, 'failed', {
          phase: 'extract',
          actor: workerId,
          rationale: clsRes.error.message,
          extra: { error: clsRes.error.message }
        });
        await Circular.updateOne({ _id: circular._id }, { $set: { status: 'failed' } });
        return { ok: false, status: 'failed', run: runDoc, error: clsRes.error };
      }

      if (!clsRes.data.isCircular) {
        await transitionRunState(runDoc, 'needs_clarification', {
          phase: 'extract',
          actor: workerId,
          rationale: clsRes.data.rationale,
          extra: { clarificationReason: `Not classified as placement circular: ${clsRes.data.rationale}` }
        });
        await Circular.updateOne({ _id: circular._id }, { $set: { status: 'flagged' } });
        await recordRunMetrics({ flagged: true });
        return { ok: true, status: 'needs_clarification', run: runDoc };
      }

      const extRes = await extractCircularRules({
        runId: runDoc._id,
        stepId: 'understand-extract',
        subject: circular.subject,
        rawText: circular.rawText,
        pdfText: circular.pdfText || '',
        ...llmOptions
      });

      if (!extRes.ok) {
        await transitionRunState(runDoc, 'failed', {
          phase: 'extract',
          actor: workerId,
          rationale: extRes.error.message,
          extra: { error: extRes.error.message }
        });
        await Circular.updateOne({ _id: circular._id }, { $set: { status: 'failed' } });
        return { ok: false, status: 'failed', run: runDoc, error: extRes.error };
      }

      rules = extRes.data;
      runDoc.extractedRules = rules;
      await Circular.updateOne({ _id: circular._id }, { $set: { extractedRules: rules } });

      if (Array.isArray(rules.ambiguities) && rules.ambiguities.length > 0) {
        const questions = rules.ambiguities.map((a) => `${a.field}: ${a.questionForCoordinator}`).join(' | ');
        await transitionRunState(runDoc, 'needs_clarification', {
          phase: 'extract',
          actor: workerId,
          rationale: `Clarification needed for ${rules.ambiguities.length} ambiguity item(s).`,
          extra: { clarificationReason: questions }
        });
        await Circular.updateOne({ _id: circular._id }, { $set: { status: 'flagged' } });
        await executeTool({
          runId: runDoc._id,
          stepId: 'notify-clarification',
          toolName: 'telegram.notifyCoordinator',
          args: {
            message: `Clarification needed for ${rules.company || circular.subject}: ${questions.slice(0, 500)}`,
            severity: 'warning'
          },
          actor: workerId,
          ...resolvedGatewayOpts
        });
        await recordRunMetrics({ flagged: true });
        return { ok: true, status: 'needs_clarification', run: runDoc };
      }

      // Deterministic student eligibility check (never performed by LLM)
      const stuRes = await executeTool({
        runId: runDoc._id,
        stepId: 'read-students',
        toolName: 'sheets.readStudents',
        args: {},
        actor: workerId,
        ...resolvedGatewayOpts
      });

      if (!stuRes.ok) {
        await transitionRunState(runDoc, 'failed', {
          phase: 'tool',
          actor: workerId,
          rationale: stuRes.error.message,
          extra: { error: stuRes.error.message }
        });
        return { ok: false, status: 'failed', run: runDoc, error: stuRes.error };
      }

      const allStudents = stuRes.data.students || [];
      const evalResult = evaluateAll(allStudents, rules);
      eligibleStudents = (evalResult.eligible || []).map((item) => item.student || item);

      runDoc.eligibilitySummary = {
        totalStudents: allStudents.length,
        eligibleCount: eligibleStudents.length,
        eligibleRollNos: eligibleStudents.map((s) => s.rollNo),
        excludedSummary: {
          notEligible: evalResult.counts.notEligible,
          needsReview: evalResult.counts.needsReview
        }
      };
      await runDoc.save();
    } else if (!Array.isArray(runDoc.plan) || runDoc.plan.length === 0) {
      // If interrupted right after understanding (before plan persistence), reconstruct eligibleStudents via gateway
      const stuRes = await executeTool({
        runId: runDoc._id,
        stepId: 'read-students-resume',
        toolName: 'sheets.readStudents',
        args: {},
        actor: workerId,
        ...resolvedGatewayOpts
      });
      if (!stuRes.ok) {
        await transitionRunState(runDoc, 'failed', {
          phase: 'tool',
          actor: workerId,
          rationale: stuRes.error.message,
          extra: { error: stuRes.error.message }
        });
        return { ok: false, status: 'failed', run: runDoc, error: stuRes.error };
      }
      const eligibleSet = new Set(runDoc.eligibilitySummary?.eligibleRollNos || []);
      eligibleStudents = (stuRes.data.students || []).filter((s) => eligibleSet.has(s.rollNo));
    }

    // =====================================================
    // STAGE 2 & 3: PLAN + VALIDATE (skip if plan already persisted on resume)
    // =====================================================
    if (!Array.isArray(runDoc.plan) || runDoc.plan.length === 0) {
      await transitionRunState(runDoc, 'planning', {
        phase: 'plan',
        actor: workerId,
        rationale: `Planning actions for ${rules.company} (${eligibleStudents.length} eligible student(s)).`
      });

      const memories = await memoryRetriever({
        company: rules.company,
        circular,
        extractedRules: rules,
        runId: runDoc._id,
        coordinatorId: runDoc.coordinatorId || null
      });
      await recordAppliedMemories({
        run: runDoc,
        memories,
        stage: 'planning',
        actor: workerId
      });

      const planRes = await planGenerator({
        runId: runDoc._id,
        circular,
        extractedRules: rules,
        eligibilitySummary: runDoc.eligibilitySummary,
        eligibleStudents,
        memories,
        llmOptions
      });

      if (!planRes.ok) {
        await transitionRunState(runDoc, 'failed', {
          phase: 'plan',
          actor: workerId,
          rationale: planRes.error.message,
          extra: { error: planRes.error.message }
        });
        await Circular.updateOne({ _id: circular._id }, { $set: { status: 'failed' } });
        return { ok: false, status: 'failed', run: runDoc, error: planRes.error };
      }

      const valRes = await validatePlan({
        runId: runDoc._id,
        plan: planRes.data,
        eligibleStudents,
        maxStepsPerRun: resolvedGatewayOpts.maxStepsPerRun ?? env.MAX_STEPS_PER_RUN,
        maxRecipients: resolvedGatewayOpts.maxRecipients ?? env.MAX_RECIPIENTS,
        actor: workerId
      });

      if (!valRes.ok) {
        await transitionRunState(runDoc, 'failed', {
          phase: 'plan',
          actor: workerId,
          rationale: valRes.error.message,
          extra: { error: valRes.error.message }
        });
        await Circular.updateOne({ _id: circular._id }, { $set: { status: 'failed' } });
        return { ok: false, status: 'failed', run: runDoc, error: valRes.error };
      }

      runDoc.trackerTabName = valRes.plan.trackerTabName || '';
      runDoc.plan = valRes.plan.steps.map((s, idx) => ({
        stepIndex: Number.isInteger(s.stepIndex) ? s.stepIndex : idx,
        toolName: s.toolName,
        args: s.args,
        rationale: s.rationale,
        status: 'pending'
      }));
      runDoc.currentStepIndex = 0;
      await runDoc.save();
    }

    // =====================================================
    // STAGE 4, 5, 6: EXECUTE -> OBSERVE -> CONTINUE
    // =====================================================
    if (runDoc.status !== 'executing') {
      await transitionRunState(runDoc, 'executing', {
        phase: 'tool',
        actor: workerId,
        rationale: `Executing planned steps starting at stepIndex ${runDoc.currentStepIndex}.`
      });
    }

    for (let idx = runDoc.currentStepIndex; idx < runDoc.plan.length; idx++) {
      await renewRunLock(runDoc._id, workerId, lockTtlMs);
      const step = runDoc.plan[idx];
      const stepId = String(step.stepIndex);

      if (step.status === 'completed') {
        runDoc.currentStepIndex = idx + 1;
        await runDoc.save();
        continue;
      }

      const tool = getToolDefinition(step.toolName);
      if (!tool) {
        const msg = `Unknown tool "${step.toolName}" at execution step ${stepId}`;
        step.status = 'failed';
        await transitionRunState(runDoc, 'failed', {
          phase: 'tool',
          actor: workerId,
          rationale: msg,
          extra: { error: msg }
        });
        return { ok: false, status: 'failed', run: runDoc, error: { code: 'TOOL_NOT_FOUND', message: msg } };
      }

      // Check human approval gate before any external_send execution
      if (tool.riskLevel === 'external_send') {
        const latestApproval = await Approval.findOne({
          runId: runDoc._id,
          stepId,
          toolName: step.toolName
        })
          .sort({ createdAt: -1 })
          .lean();

        if (latestApproval?.status === 'rejected') {
          step.status = 'skipped';
          await transitionRunState(runDoc, 'cancelled', {
            phase: 'approval',
            actor: workerId,
            rationale: `Coordinator rejected approval ${latestApproval._id}; run cancelled.`,
            extra: { error: latestApproval.decisionComment || 'Rejected by coordinator' }
          });
          return { ok: true, status: 'cancelled', run: runDoc, approval: latestApproval };
        }

        if (!latestApproval || latestApproval.status === 'pending') {
          const approval =
            latestApproval ||
            (await createApprovalRequest({
              run: runDoc,
              circular,
              step,
              kind: 'initial',
              actor: workerId
            }));

          step.status = 'awaiting_approval';
          await transitionRunState(runDoc, 'awaiting_approval', {
            phase: 'approval',
            actor: workerId,
            rationale: `Paused before ${step.toolName} awaiting coordinator approval ${approval._id}.`,
            extra: { pendingApprovalId: approval._id }
          });

          // Send Telegram notification via gateway (non-blocking if already notified for this step)
          if (!latestApproval) {
            const tgRes = await executeTool({
              runId: runDoc._id,
              stepId: `notify-approval-${step.stepIndex}`,
              toolName: 'telegram.notifyCoordinator',
              args: {
                message: formatApprovalNotificationText(approval),
                severity: 'action_required',
                approvalId: String(approval._id)
              },
              actor: workerId,
              ...resolvedGatewayOpts
            });
            if (tgRes.ok && tgRes.data?.messageId && /^\d+$/.test(String(tgRes.data.messageId))) {
              await Approval.updateOne(
                { _id: approval._id },
                { $set: { telegramMessageId: Number(tgRes.data.messageId) } }
              );
            }
          }

          return { ok: true, status: 'awaiting_approval', run: runDoc, approval };
        }

        if (latestApproval.status !== 'approved') {
          const msg = `Approval ${latestApproval._id} is in "${latestApproval.status}" state; cannot execute send.`;
          step.status = 'failed';
          await transitionRunState(runDoc, 'failed', {
            phase: 'approval',
            actor: workerId,
            rationale: msg,
            extra: { error: msg }
          });
          return {
            ok: false,
            status: 'failed',
            run: runDoc,
            error: { code: 'APPROVAL_REQUIRED', message: msg }
          };
        }

        // Apply coordinator-edited payload if edited before approval confirmation
        if (latestApproval.editedPayload) {
          step.args = {
            subject: latestApproval.editedPayload.subject,
            bodyTemplate: latestApproval.editedPayload.bodyTemplate,
            recipients: (latestApproval.editedPayload.recipients || []).map((r) => ({
              rollNo: String(r.rollNo),
              name: String(r.name),
              email: String(r.email)
            }))
          };
        }
      }

      step.status = 'running';
      await runDoc.save();

      const execRes = await executeTool({
        runId: runDoc._id,
        stepId,
        toolName: step.toolName,
        args: step.args,
        actor: workerId,
        ...resolvedGatewayOpts
      });

      if (!execRes.ok) {
        step.status = 'failed';
        runDoc.observations.push({
          stepIndex: step.stepIndex,
          stepId,
          toolName: step.toolName,
          ok: false,
          error: execRes.error,
          observedAt: new Date()
        });
        await transitionRunState(runDoc, 'failed', {
          phase: 'tool',
          actor: workerId,
          rationale: `Step ${stepId} (${step.toolName}) failed: ${execRes.error.message}`,
          extra: { error: `${execRes.error.code}: ${execRes.error.message}` }
        });
        await Circular.updateOne({ _id: circular._id }, { $set: { status: 'failed' } });
        return { ok: false, status: 'failed', run: runDoc, error: execRes.error };
      }

      // Observe and persist completion before moving to next step
      step.status = 'completed';
      runDoc.currentStepIndex = idx + 1;
      runDoc.stepsExecuted = (runDoc.stepsExecuted || 0) + 1;
      runDoc.observations.push({
        stepIndex: step.stepIndex,
        stepId,
        toolName: step.toolName,
        ok: true,
        summary: maskPii(execRes.data),
        observedAt: new Date()
      });

      if (step.toolName === 'gmail.sendEmail') {
        const sentEmails = (step.args?.recipients || []).map((r) => `initial:${String(r.email).toLowerCase()}`);
        runDoc.sentRecipientKeys = [...new Set([...(runDoc.sentRecipientKeys || []), ...sentEmails])];
        runDoc.pendingApprovalId = null;
      }

      await runDoc.save();

      // Test hook to simulate a sudden mid-run process crash right after persisting a completed step
      if (stopAfterStepIndex !== null && step.stepIndex === stopAfterStepIndex) {
        return {
          ok: true,
          status: runDoc.status,
          simulatedRestartPause: true,
          run: runDoc
        };
      }
    }

    const durationMs = runDoc.startedAt ? Date.now() - new Date(runDoc.startedAt).getTime() : 0;
    await transitionRunState(runDoc, 'completed', {
      phase: 'system',
      actor: workerId,
      rationale: `Completed all ${runDoc.plan.length} step(s) for ${rules.company}.`,
      extra: { completedAt: new Date() }
    });
    await Circular.updateOne({ _id: circular._id }, { $set: { status: 'processed' } });
    await recordRunMetrics({
      completed: true,
      studentsReached: runDoc.eligibilitySummary?.eligibleCount || 0,
      durationMs
    });

    return { ok: true, status: 'completed', run: runDoc };
  } catch (err) {
    logger.error({ runId: String(runDoc?._id || ''), errMessage: err.message }, 'Unhandled error in agent loop');
    if (runDoc) {
      await transitionRunState(runDoc, 'failed', {
        phase: 'system',
        actor: workerId,
        rationale: err.message,
        extra: { error: err.message }
      });
    }
    return {
      ok: false,
      status: 'failed',
      run: runDoc,
      error: { code: 'AGENT_LOOP_ERROR', message: err.message }
    };
  } finally {
    if (runDoc?._id) {
      await releaseRunLock(runDoc._id, workerId);
    }
  }
}

/**
 * Resume a specific Run by runId from its last persisted state & stepIndex.
 */
export async function resumeRun(runId, options = {}) {
  const run = await Run.findById(runId).lean();
  if (!run) {
    return { ok: false, error: { code: 'NOT_FOUND', message: `Run ${runId} not found` } };
  }
  return executeCircularRun({
    circularId: run.circularId,
    runId: run._id,
    mode: run.mode,
    ...options
  });
}

/**
 * Scan MongoDB on server startup for unfinished runs (queued, understanding, planning,
 * executing, or awaiting_approval runs whose Approval was already confirmed) and resume them safely.
 */
export async function resumePendingRuns(options = {}) {
  const now = new Date();
  const candidates = await Run.find({
    status: { $in: ['queued', 'understanding', 'planning', 'executing', 'awaiting_approval'] },
    $or: [
      { lockOwner: null },
      { lockOwner: '' },
      { lockExpiresAt: { $lte: now } },
      { lockExpiresAt: null }
    ]
  })
    .sort({ createdAt: 1 })
    .lean();

  const results = [];
  for (const candidate of candidates) {
    if (candidate.status === 'awaiting_approval') {
      const step = candidate.plan?.[candidate.currentStepIndex];
      if (!step) continue;
      const approval = await Approval.findOne({
        runId: candidate._id,
        stepId: String(step.stepIndex),
        toolName: step.toolName
      })
        .sort({ createdAt: -1 })
        .lean();
      if (!approval || (approval.status !== 'approved' && approval.status !== 'rejected')) {
        continue; // Still genuinely waiting on coordinator decision
      }
    }

    const res = await resumeRun(candidate._id, options);
    results.push({ runId: String(candidate._id), status: res.status, ok: res.ok });
  }

  return results;
}
