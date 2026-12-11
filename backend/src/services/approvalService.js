import mongoose from 'mongoose';
import { z } from 'zod';
import { env } from '../config/env.js';
import { Approval, Run } from '../models/index.js';
import { buildMemorySuggestionFromEdit } from '../memory/memoryService.js';
import { executeTool } from '../tools/gateway.js';
import { recordAuditEvent } from './audit.js';
import { computeApprovalPayloadHash, normalizeRecipients } from './payloadHash.js';
import { maskPii } from './piiMasker.js';

const editPayloadSchema = z.object({
  subject: z.string().trim().min(1, 'subject is required').max(300),
  bodyTemplate: z.string().trim().min(1, 'bodyTemplate is required').max(10000)
});

/**
 * Build a coordinator-safe summary object (no full student contact lists or secrets)
 * displayed in Telegram notifications and the approvals dashboard.
 */
export function buildApprovalSummary({ run = {}, circular = {}, step = {}, args = {} }) {
  const rules = run.extractedRules || {};
  const recipients = Array.isArray(args.recipients) ? args.recipients : [];
  const branchText = rules.allBranchesEligible
    ? 'All branches'
    : (rules.eligibleBranches || []).join(', ') || 'Unspecified';

  const criteriaParts = [`Branches: ${branchText}`];
  if (rules.eligibleBatches?.length) criteriaParts.push(`Batches: ${rules.eligibleBatches.join(', ')}`);
  if (rules.minCgpa !== null && rules.minCgpa !== undefined) criteriaParts.push(`CGPA >= ${rules.minCgpa}`);
  if (rules.minAggregatePct !== null && rules.minAggregatePct !== undefined) {
    criteriaParts.push(`Aggregate >= ${rules.minAggregatePct}%`);
  }
  if (rules.maxStandingArrears !== null && rules.maxStandingArrears !== undefined) {
    criteriaParts.push(`Standing Arrears <= ${rules.maxStandingArrears}`);
  }

  return {
    companyName: rules.company || circular.subject || 'Placement Drive',
    role: rules.role || 'Candidate',
    eligibleCount: recipients.length,
    eligibilityCriteria: criteriaParts.join(' | '),
    subject: String(args.subject || ''),
    messagePreview: String(args.bodyTemplate || '').slice(0, 280),
    deadline: rules.registrationDeadline || null,
    trackerTabName: run.trackerTabName || ''
  };
}

function formatDiffPreview(approval) {
  const orig = approval.originalPayload || { subject: '', bodyTemplate: '', recipients: [] };
  const active = approval.editedPayload || orig;
  const changedFields = [];
  if (orig.subject !== active.subject) changedFields.push('subject');
  if (orig.bodyTemplate !== active.bodyTemplate) changedFields.push('bodyTemplate');

  return {
    hasEdits: changedFields.length > 0,
    changedFields,
    original: {
      subject: orig.subject,
      bodyTemplate: orig.bodyTemplate,
      recipientCount: (orig.recipients || []).length
    },
    current: {
      subject: active.subject,
      bodyTemplate: active.bodyTemplate,
      recipientCount: (active.recipients || []).length
    }
  };
}

/**
 * Sanitize an Approval document before returning via REST APIs so student emails
 * and PII never leak directly in approval summaries.
 */
export function serializeSafeApproval(approvalDoc) {
  const approval = approvalDoc?.toObject ? approvalDoc.toObject() : approvalDoc;
  if (!approval) return null;

  return {
    _id: String(approval._id),
    runId: String(approval.runId),
    stepId: approval.stepId,
    kind: approval.kind,
    toolName: approval.toolName,
    status: approval.status,
    summary: maskPii(approval.summary || {}),
    preview: maskPii(formatDiffPreview(approval)),
    editHistory: maskPii(approval.editHistory || []),
    expiresAt: approval.expiresAt,
    decisionBy: approval.decisionBy,
    approvedBy: approval.approvedBy ? String(approval.approvedBy) : null,
    rejectedBy: approval.rejectedBy ? String(approval.rejectedBy) : null,
    editedBy: approval.editedBy ? String(approval.editedBy) : null,
    decisionComment: approval.decisionComment,
    decidedAt: approval.decidedAt,
    consumedAt: approval.consumedAt,
    createdAt: approval.createdAt,
    updatedAt: approval.updatedAt
  };
}

/**
 * Create (or reuse an existing pending) single-use Approval record in MongoDB
 * bound to exact runId, stepId, toolName, subject, bodyTemplate, and recipients.
 */
export async function createApprovalRequest({
  run,
  circular = {},
  step,
  kind = 'initial',
  actor = 'agent-loop',
  approvalTtlMs = env.APPROVAL_TTL_MS
}) {
  const stepId = String(step.stepIndex ?? step.stepId ?? '0');
  const args = step.args || {};
  const normalizedRecipients = normalizeRecipients(args.recipients || []);

  const existing = await Approval.findOne({
    runId: run._id,
    stepId,
    toolName: step.toolName,
    status: { $in: ['pending', 'approved'] }
  }).sort({ createdAt: -1 });

  if (existing) {
    return existing;
  }

  const payload = {
    subject: String(args.subject || ''),
    bodyTemplate: String(args.bodyTemplate || ''),
    recipients: normalizedRecipients
  };

  const payloadHash = computeApprovalPayloadHash({
    runId: run._id,
    stepId,
    toolName: step.toolName,
    subject: payload.subject,
    bodyTemplate: payload.bodyTemplate,
    recipients: payload.recipients
  });

  const summary = buildApprovalSummary({ run, circular, step, args: payload });

  const approval = await Approval.create({
    runId: run._id,
    stepId,
    kind,
    toolName: step.toolName,
    status: 'pending',
    originalPayload: payload,
    originalPayloadHash: payloadHash,
    summary,
    authorizedCoordinatorChatId: env.TELEGRAM_COORDINATOR_CHAT_ID || '',
    expiresAt: new Date(Date.now() + approvalTtlMs)
  });

  await recordAuditEvent({
    runId: run._id,
    stepId,
    event: 'approval_requested',
    phase: 'approval',
    toolName: step.toolName,
    riskLevel: 'external_send',
    status: 'info',
    actor,
    payloadHash,
    rationale: `Created approval request ${approval._id} for ${normalizedRecipients.length} eligible recipient(s).`,
    result: {
      approvalId: String(approval._id),
      kind,
      summary
    }
  });

  return approval;
}

export function formatApprovalNotificationText(approval) {
  const s = approval.summary || {};
  return [
    `Approval Required (${approval.kind === 'reminder' ? 'Reminder Batch' : 'Initial Circular'})`,
    `Approval ID: ${approval._id}`,
    `Company: ${s.companyName || 'N/A'} | Role: ${s.role || 'N/A'}`,
    `Eligible Students: ${s.eligibleCount ?? 0}`,
    `Criteria: ${s.eligibilityCriteria || 'N/A'}`,
    `Tracker: ${s.trackerTabName || 'N/A'} | Deadline: ${s.deadline || 'N/A'}`,
    `Subject: ${s.subject || ''}`,
    `Preview: ${String(s.messagePreview || '').slice(0, 160)}`,
    `Actions: Approve (approve:${approval._id}) | Edit | Reject (reject:${approval._id})`
  ].join('\n');
}

async function authorizeApprovalAction({
  approval,
  actorChannel,
  actorId,
  authorizedCoordinatorChatId = env.TELEGRAM_COORDINATOR_CHAT_ID,
  expectedRunId,
  expectedStepId
}) {
  if (expectedRunId && String(approval.runId) !== String(expectedRunId)) {
    return { ok: false, statusCode: 400, code: 'APPROVAL_MISMATCH', message: 'runId does not match approval' };
  }
  if (expectedStepId !== undefined && expectedStepId !== null && String(approval.stepId) !== String(expectedStepId)) {
    return { ok: false, statusCode: 400, code: 'APPROVAL_MISMATCH', message: 'stepId does not match approval' };
  }

  if (actorChannel === 'telegram') {
    const allowedChatId = String(approval.authorizedCoordinatorChatId || authorizedCoordinatorChatId || '').trim();
    const incomingId = String(actorId || '').trim();
    if (!allowedChatId || !incomingId || incomingId !== allowedChatId) {
      await recordAuditEvent({
        runId: approval.runId,
        stepId: approval.stepId,
        event: 'approval_blocked',
        phase: 'approval',
        toolName: approval.toolName,
        riskLevel: 'external_send',
        status: 'blocked',
        actor: `telegram:${incomingId || 'unknown'}`,
        rationale: 'Rejected unauthorized Telegram coordinator callback.',
        errorCode: 'UNAUTHORIZED_COORDINATOR',
        error: 'Only the authorized placement coordinator can act on approvals.'
      });
      return {
        ok: false,
        statusCode: 403,
        code: 'UNAUTHORIZED_COORDINATOR',
        message: 'Unauthorized Telegram coordinator identity'
      };
    }
  }

  if (approval.expiresAt && new Date(approval.expiresAt) <= new Date()) {
    await Approval.updateOne(
      { _id: approval._id, status: 'pending' },
      { $set: { status: 'invalidated', decisionComment: 'Approval expired', decidedAt: new Date() } }
    );
    await recordAuditEvent({
      runId: approval.runId,
      stepId: approval.stepId,
      event: 'approval_expired',
      phase: 'approval',
      toolName: approval.toolName,
      riskLevel: 'external_send',
      status: 'blocked',
      actor: `${actorChannel}:${actorId}`,
      rationale: `Approval ${approval._id} expired before decision.`,
      errorCode: 'APPROVAL_EXPIRED',
      error: 'Approval has expired'
    });
    return {
      ok: false,
      statusCode: 410,
      code: 'APPROVAL_EXPIRED',
      message: 'Approval has expired; request a fresh approval'
    };
  }

  return { ok: true };
}

export async function listApprovals({ status = 'pending' } = {}) {
  const query = status && status !== 'all' ? { status } : {};
  const docs = await Approval.find(query).sort({ createdAt: -1 }).lean();
  return docs.map(serializeSafeApproval);
}

export async function getApprovalDetails(approvalId) {
  if (!approvalId || !mongoose.Types.ObjectId.isValid(String(approvalId))) {
    return { ok: false, statusCode: 400, error: { code: 'VALIDATION_FAILED', message: 'Invalid approvalId' } };
  }
  const approval = await Approval.findById(approvalId).lean();
  if (!approval) {
    return { ok: false, statusCode: 404, error: { code: 'NOT_FOUND', message: 'Approval not found' } };
  }
  return { ok: true, approval: serializeSafeApproval(approval) };
}

/**
 * Edit an approval's subject/bodyTemplate while keeping status "pending".
 * Preserves original & edited payloads in audit history and returns a preview
 * plus a confirmation prompt ("Remember this for future circulars?").
 */
export async function editApproval({
  approvalId,
  subject,
  bodyTemplate,
  actorChannel = 'dashboard',
  actorId = 'coordinator',
  userId = null,
  actorRole = '',
  authorizedCoordinatorChatId = env.TELEGRAM_COORDINATOR_CHAT_ID
}) {
  if (!approvalId || !mongoose.Types.ObjectId.isValid(String(approvalId))) {
    return { ok: false, statusCode: 400, error: { code: 'VALIDATION_FAILED', message: 'Invalid approvalId' } };
  }

  const parsedEdit = editPayloadSchema.safeParse({ subject, bodyTemplate });
  if (!parsedEdit.success) {
    return {
      ok: false,
      statusCode: 400,
      error: {
        code: 'VALIDATION_FAILED',
        message: parsedEdit.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
      }
    };
  }

  const approval = await Approval.findById(approvalId);
  if (!approval) {
    return { ok: false, statusCode: 404, error: { code: 'NOT_FOUND', message: 'Approval not found' } };
  }

  const authCheck = await authorizeApprovalAction({
    approval,
    actorChannel,
    actorId,
    authorizedCoordinatorChatId
  });
  if (!authCheck.ok) {
    return { ok: false, statusCode: authCheck.statusCode, error: { code: authCheck.code, message: authCheck.message } };
  }

  if (approval.status !== 'pending') {
    return {
      ok: false,
      statusCode: 409,
      error: {
        code: 'APPROVAL_NOT_PENDING',
        message: `Cannot edit approval in "${approval.status}" state`
      }
    };
  }

  const previousActive = approval.editedPayload || approval.originalPayload;
  const editedPayload = {
    subject: parsedEdit.data.subject,
    bodyTemplate: parsedEdit.data.bodyTemplate,
    recipients: approval.originalPayload.recipients
  };

  approval.editedPayload = editedPayload;
  approval.summary = {
    ...(approval.summary || {}),
    subject: editedPayload.subject,
    messagePreview: editedPayload.bodyTemplate.slice(0, 280)
  };
  approval.editHistory.push({
    previous: {
      subject: previousActive.subject,
      bodyTemplate: previousActive.bodyTemplate
    },
    edited: {
      subject: editedPayload.subject,
      bodyTemplate: editedPayload.bodyTemplate
    },
    editedBy: userId && mongoose.Types.ObjectId.isValid(String(userId)) ? String(userId) : `${actorChannel}:${actorId}`,
    editedAt: new Date()
  });

  if (userId && mongoose.Types.ObjectId.isValid(String(userId))) {
    approval.editedBy = userId;
  }

  await approval.save();

  await recordAuditEvent({
    runId: approval.runId,
    stepId: approval.stepId,
    event: 'approval_edited',
    phase: 'approval',
    toolName: approval.toolName,
    riskLevel: 'external_send',
    status: 'info',
    actor: `${actorChannel}:${userId || actorId}`,
    actorId: userId ? String(userId) : String(actorId || ''),
    actorRole: actorRole || (actorChannel === 'telegram' ? 'coordinator' : ''),
    rationale: `Coordinator edited approval ${approval._id} preview; awaiting explicit approval confirmation.`,
    args: {
      before: { subject: previousActive.subject, bodyTemplate: previousActive.bodyTemplate },
      after: { subject: editedPayload.subject, bodyTemplate: editedPayload.bodyTemplate }
    }
  });

  const meaningfulChange =
    approval.originalPayload.subject !== editedPayload.subject ||
    approval.originalPayload.bodyTemplate !== editedPayload.bodyTemplate;

  const suggestedMemory = meaningfulChange
    ? buildMemorySuggestionFromEdit({ approval })
    : null;

  return {
    ok: true,
    approval: serializeSafeApproval(approval),
    requiresConfirmation: true,
    askRememberMemory: meaningfulChange,
    rememberPrompt: meaningfulChange ? 'Remember this for future circulars?' : null,
    suggestedMemory
  };
}

/**
 * Approve a pending approval atomically, compute/bind its payload hash,
 * log approval_approved, and dispatch either run resumption (initial circular)
 * or gateway-enforced reminder delivery (reminder batch).
 */
export async function approveApproval({
  approvalId,
  actorChannel = 'dashboard',
  actorId = 'coordinator',
  userId = null,
  actorRole = '',
  authorizedCoordinatorChatId = env.TELEGRAM_COORDINATOR_CHAT_ID,
  expectedRunId = null,
  expectedStepId = null,
  resume = true,
  resumeOptions = {},
  gatewayOptions = {}
}) {
  if (!approvalId || !mongoose.Types.ObjectId.isValid(String(approvalId))) {
    return { ok: false, statusCode: 400, error: { code: 'VALIDATION_FAILED', message: 'Invalid approvalId' } };
  }

  const existing = await Approval.findById(approvalId);
  if (!existing) {
    return { ok: false, statusCode: 404, error: { code: 'NOT_FOUND', message: 'Approval not found' } };
  }

  const authCheck = await authorizeApprovalAction({
    approval: existing,
    actorChannel,
    actorId,
    authorizedCoordinatorChatId,
    expectedRunId,
    expectedStepId
  });
  if (!authCheck.ok) {
    return { ok: false, statusCode: authCheck.statusCode, error: { code: authCheck.code, message: authCheck.message } };
  }

  if (existing.status !== 'pending') {
    const code = existing.status === 'consumed' || existing.status === 'approved'
      ? 'APPROVAL_ALREADY_USED'
      : 'APPROVAL_NOT_PENDING';
    await recordAuditEvent({
      runId: existing.runId,
      stepId: existing.stepId,
      event: 'approval_blocked',
      phase: 'approval',
      toolName: existing.toolName,
      riskLevel: 'external_send',
      status: 'blocked',
      actor: `${actorChannel}:${actorId}`,
      rationale: `Blocked duplicate/invalid approve attempt when status="${existing.status}".`,
      errorCode: code
    });
    return {
      ok: false,
      statusCode: 409,
      error: { code, message: `Approval is already "${existing.status}" and cannot be reused` }
    };
  }

  const activePayload = existing.editedPayload || existing.originalPayload;
  const normalizedRecipients = normalizeRecipients(activePayload.recipients || []);
  const approvedHash = computeApprovalPayloadHash({
    runId: existing.runId,
    stepId: existing.stepId,
    toolName: existing.toolName,
    subject: activePayload.subject,
    bodyTemplate: activePayload.bodyTemplate,
    recipients: normalizedRecipients
  });

  const validUserId = userId && mongoose.Types.ObjectId.isValid(String(userId)) ? userId : null;
  const now = new Date();
  const approvedDoc = await Approval.findOneAndUpdate(
    {
      _id: existing._id,
      status: 'pending',
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }]
    },
    {
      $set: {
        status: 'approved',
        approvedPayloadHash: approvedHash,
        approvedBy: validUserId,
        decisionBy: actorChannel,
        decisionActorId: String(validUserId || actorId),
        decidedAt: now
      }
    },
    { new: true }
  );

  if (!approvedDoc) {
    return {
      ok: false,
      statusCode: 409,
      error: {
        code: 'APPROVAL_ALREADY_USED',
        message: 'Approval could not be approved (concurrent decision or expired)'
      }
    };
  }

  await recordAuditEvent({
    runId: approvedDoc.runId,
    stepId: approvedDoc.stepId,
    event: 'approval_approved',
    phase: 'approval',
    toolName: approvedDoc.toolName,
    riskLevel: 'external_send',
    status: 'succeeded',
    actor: `${actorChannel}:${validUserId || actorId}`,
    actorId: validUserId ? String(validUserId) : String(actorId || ''),
    actorRole: actorRole || (actorChannel === 'telegram' ? 'coordinator' : ''),
    payloadHash: approvedHash,
    rationale: `Coordinator approved ${approvedDoc.kind} send via ${actorChannel}.`,
    result: { approvalId: String(approvedDoc._id), kind: approvedDoc.kind }
  });

  let executionResult = null;

  if (resume) {
    if (approvedDoc.kind === 'initial') {
      const { resumeRun } = await import('../agent/loop.js');
      executionResult = await resumeRun(approvedDoc.runId, resumeOptions);
    } else if (approvedDoc.kind === 'reminder') {
      executionResult = await executeTool({
        runId: approvedDoc.runId,
        stepId: approvedDoc.stepId,
        toolName: approvedDoc.toolName,
        args: {
          subject: activePayload.subject,
          bodyTemplate: activePayload.bodyTemplate,
          recipients: normalizedRecipients
        },
        actor: `${actorChannel}:${actorId}`,
        ...gatewayOptions
      });
      if (executionResult.ok) {
        const reminderKeys = normalizedRecipients.map(
          (r) => `reminder:${approvedDoc._id}:${String(r.email).toLowerCase()}`
        );
        await Run.updateOne(
          { _id: approvedDoc.runId },
          { $addToSet: { sentRecipientKeys: { $each: reminderKeys } } }
        );
      }
    }
  }

  const latestApproval = await Approval.findById(approvedDoc._id).lean();
  return {
    ok: true,
    approval: serializeSafeApproval(latestApproval),
    executionResult
  };
}

/**
 * Reject a pending approval atomically, record reason, and cancel the paused run
 * (for initial circular approvals).
 */
export async function rejectApproval({
  approvalId,
  reason = 'Rejected by coordinator',
  actorChannel = 'dashboard',
  actorId = 'coordinator',
  userId = null,
  actorRole = '',
  authorizedCoordinatorChatId = env.TELEGRAM_COORDINATOR_CHAT_ID,
  expectedRunId = null,
  expectedStepId = null
}) {
  if (!approvalId || !mongoose.Types.ObjectId.isValid(String(approvalId))) {
    return { ok: false, statusCode: 400, error: { code: 'VALIDATION_FAILED', message: 'Invalid approvalId' } };
  }

  const existing = await Approval.findById(approvalId);
  if (!existing) {
    return { ok: false, statusCode: 404, error: { code: 'NOT_FOUND', message: 'Approval not found' } };
  }

  const authCheck = await authorizeApprovalAction({
    approval: existing,
    actorChannel,
    actorId,
    authorizedCoordinatorChatId,
    expectedRunId,
    expectedStepId
  });
  if (!authCheck.ok) {
    return { ok: false, statusCode: authCheck.statusCode, error: { code: authCheck.code, message: authCheck.message } };
  }

  if (existing.status !== 'pending') {
    return {
      ok: false,
      statusCode: 409,
      error: {
        code: 'APPROVAL_ALREADY_USED',
        message: `Approval is already "${existing.status}" and cannot be rejected`
      }
    };
  }

  const validUserId = userId && mongoose.Types.ObjectId.isValid(String(userId)) ? userId : null;
  const rejectedDoc = await Approval.findOneAndUpdate(
    { _id: existing._id, status: 'pending' },
    {
      $set: {
        status: 'rejected',
        rejectedBy: validUserId,
        decisionBy: actorChannel,
        decisionActorId: String(validUserId || actorId),
        decisionComment: String(reason || 'Rejected by coordinator'),
        decidedAt: new Date()
      }
    },
    { new: true }
  );

  if (!rejectedDoc) {
    return {
      ok: false,
      statusCode: 409,
      error: { code: 'APPROVAL_ALREADY_USED', message: 'Approval already processed' }
    };
  }

  await recordAuditEvent({
    runId: rejectedDoc.runId,
    stepId: rejectedDoc.stepId,
    event: 'approval_rejected',
    phase: 'approval',
    toolName: rejectedDoc.toolName,
    riskLevel: 'external_send',
    status: 'info',
    actor: `${actorChannel}:${validUserId || actorId}`,
    actorId: validUserId ? String(validUserId) : String(actorId || ''),
    actorRole: actorRole || (actorChannel === 'telegram' ? 'coordinator' : ''),
    rationale: `Coordinator rejected approval ${rejectedDoc._id}: ${rejectedDoc.decisionComment}`,
    result: { approvalId: String(rejectedDoc._id), reason: rejectedDoc.decisionComment }
  });

  if (rejectedDoc.kind === 'initial') {
    const run = await Run.findById(rejectedDoc.runId);
    if (run && run.status === 'awaiting_approval') {
      const step = run.plan.find((s) => String(s.stepIndex) === String(rejectedDoc.stepId));
      if (step) step.status = 'skipped';
      run.pendingApprovalId = null;
      const { transitionRunState } = await import('../agent/loop.js');
      await transitionRunState(run, 'cancelled', {
        phase: 'approval',
        actor: `${actorChannel}:${actorId}`,
        rationale: `Run cancelled because coordinator rejected approval: ${rejectedDoc.decisionComment}`,
        extra: { error: rejectedDoc.decisionComment }
      });
    }
  }

  return {
    ok: true,
    approval: serializeSafeApproval(rejectedDoc)
  };
}
