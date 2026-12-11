import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { Approval, AuditEvent, Student, ToolExecution } from '../models/index.js';
import { isEmailAllowedByPattern } from '../services/allowlistPattern.js';
import { recordAuditEvent } from '../services/audit.js';
import { computeApprovalPayloadHash, normalizeRecipients } from '../services/payloadHash.js';
import { maskPiiString } from '../services/piiMasker.js';
import { mapExternalError } from '../integrations/httpRetry.js';
import { fetchLiveStudentAllowlist } from './live/sheets.js';
import { getToolDefinition } from './registry.js';

const DEFAULT_TIMEOUT_MS = 15000;
const ALLOWLIST_CACHE_TTL_MS = 60000;
const PRESERVED_ERROR_CODES = new Set([
  'TIMEOUT',
  'AUTH_FAILED',
  'RATE_LIMITED',
  'NOT_FOUND',
  'EXTERNAL_API_ERROR'
]);

// Per-runId live allowlist cache so repeated checks in the same run don't hit Sheets repeatedly
const liveAllowlistCache = new Map();

export function clearLiveAllowlistCache(runId) {
  if (runId) {
    liveAllowlistCache.delete(String(runId));
  } else {
    liveAllowlistCache.clear();
  }
}

function fail(code, message, extra = {}) {
  return { ok: false, error: { code, message }, ...extra };
}

/**
 * Strip student roster arrays (students, rows, recipients, sent/failed lists)
 * down to privacy-preserving counts before saving tool args/results into AuditEvent.
 */
function summarizeForAudit(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return payload;
  }
  const copy = { ...payload };
  if (Array.isArray(copy.students)) {
    copy.studentCount = copy.students.length;
    copy.students = `[${copy.students.length} students redacted]`;
  }
  if (Array.isArray(copy.rows)) {
    copy.rowsCount = copy.rows.length;
    copy.rows = `[${copy.rows.length} rows redacted]`;
  }
  if (Array.isArray(copy.recipients)) {
    copy.recipientsCount = copy.recipients.length;
    copy.recipients = `[${copy.recipients.length} recipients redacted]`;
  }
  if (Array.isArray(copy.sent)) {
    copy.sentCount = copy.sentCount ?? copy.sent.length;
    copy.sent = `[${copy.sent.length} sent entries redacted]`;
  }
  if (Array.isArray(copy.failed)) {
    copy.failedCount = copy.failed.length;
    copy.failed = copy.failed.map((f) => ({ errorCode: f?.errorCode || 'FAILED' }));
  }
  return copy;
}

function formatZodError(zodError) {
  return zodError.issues
    .map((issue) => {
      if (issue.code === 'unrecognized_keys') {
        return `field "${issue.keys.join(', ')}" is not allowed`;
      }
      const field = issue.path.length > 0 ? issue.path.join('.') : 'args';
      return `field "${field}": ${issue.message}`;
    })
    .join('; ');
}

/**
 * Resolve the allowed recipient email Set.
 * - TOOL_MODE=mock: queries the MongoDB Student collection.
 * - TOOL_MODE=live: fetches directly from Google master sheet (cached per runId),
 *   and logs a separate allowlist_lookup AuditEvent (count only, no emails).
 */
async function getAllowedEmailSet({
  runId,
  stepId,
  actor,
  toolMode,
  recipientEmails,
  liveAllowlistLoader = fetchLiveStudentAllowlist
}) {
  if (toolMode !== 'live') {
    const allowedStudents = await Student.find({ email: { $in: recipientEmails } })
      .select('email')
      .lean();
    return new Set(allowedStudents.map((s) => s.email.toLowerCase()));
  }

  const cacheKey = String(runId);
  const cached = liveAllowlistCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.emailSet;
  }

  let emails;
  try {
    emails = await liveAllowlistLoader();
  } catch (err) {
    throw mapExternalError(err);
  }
  const emailSet = new Set(emails.map((e) => String(e).trim().toLowerCase()).filter(Boolean));

  liveAllowlistCache.set(cacheKey, {
    emailSet,
    expiresAt: Date.now() + ALLOWLIST_CACHE_TTL_MS
  });

  await recordAuditEvent({
    runId,
    stepId,
    event: 'allowlist_lookup',
    phase: 'tool',
    toolName: 'sheets.allowlist_internal',
    riskLevel: 'read',
    status: 'info',
    actor,
    rationale: `Loaded live student allowlist (${emailSet.size} entries) from Google master sheet`,
    result: { source: 'google_sheets', allowedCount: emailSet.size }
  });

  return emailSet;
}

/**
 * Single Tool Gateway Checkpoint.
 * ALL tool calls must pass through executeTool(). Never throws raw errors.
 */
export async function executeTool({
  runId,
  stepId,
  toolName,
  args = {},
  actor = 'agent',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  toolMode = env.TOOL_MODE,
  telegramMode = env.TELEGRAM_MODE,
  liveSendAllowedPattern = env.LIVE_SEND_ALLOWED_PATTERN,
  maxStepsPerRun = env.MAX_STEPS_PER_RUN,
  maxRecipients = env.MAX_RECIPIENTS,
  liveAllowlistLoader = fetchLiveStudentAllowlist
} = {}) {
  const startedAtMs = Date.now();
  const stepIdStr = String(stepId ?? '').trim();

  if (!runId || !mongoose.Types.ObjectId.isValid(String(runId))) {
    return fail('VALIDATION_FAILED', 'field "runId": must be a valid ObjectId');
  }
  if (!stepIdStr) {
    return fail('VALIDATION_FAILED', 'field "stepId": must be a non-empty string or number');
  }

  const blockCall = async (code, message, { riskLevel = 'none', payloadHash = '', rawArgs = args } = {}) => {
    try {
      await recordAuditEvent({
        runId,
        stepId: stepIdStr,
        event: 'tool_call_blocked',
        phase: 'tool',
        toolName: String(toolName || ''),
        riskLevel,
        status: 'blocked',
        actor,
        payloadHash,
        rationale: message,
        args: summarizeForAudit(rawArgs),
        error: message,
        errorCode: code,
        durationMs: Date.now() - startedAtMs
      });
    } catch (auditErr) {
      logger.error({ errMessage: auditErr.message, toolName }, 'Failed to write blocked AuditEvent');
    }
    logger.warn({ runId: String(runId), stepId: stepIdStr, toolName, code }, 'Tool call blocked by gateway');
    return fail(code, message);
  };

  try {
    // a. Tool exists in registry
    const tool = getToolDefinition(toolName);
    if (!tool) {
      return await blockCall('TOOL_NOT_FOUND', `Unknown tool "${toolName}"`);
    }

    // b. Validate args with strict Zod schema
    const parsed = tool.inputSchema.safeParse(args);
    if (!parsed.success) {
      return await blockCall(
        'VALIDATION_FAILED',
        `Validation failed: ${formatZodError(parsed.error)}`,
        { riskLevel: tool.riskLevel }
      );
    }

    let validatedArgs = parsed.data;
    let payloadHash = '';

    // Normalize recipients early for external_send so hashing & allowlist checks are canonical
    if (tool.riskLevel === 'external_send') {
      const normalizedRecipients = normalizeRecipients(validatedArgs.recipients);
      validatedArgs = { ...validatedArgs, recipients: normalizedRecipients };
      payloadHash = computeApprovalPayloadHash({
        runId,
        stepId: stepIdStr,
        toolName,
        subject: validatedArgs.subject,
        bodyTemplate: validatedArgs.bodyTemplate,
        recipients: normalizedRecipients
      });
    }

    // c. Enforce MAX_STEPS_PER_RUN counting distinct stepIds that reached tool_call_started
    const startedSteps = await AuditEvent.distinct('stepId', {
      runId,
      event: 'tool_call_started'
    });
    if (!startedSteps.includes(stepIdStr) && startedSteps.length >= maxStepsPerRun) {
      return await blockCall(
        'LIMIT_EXCEEDED',
        `Run step limit exceeded (MAX_STEPS_PER_RUN=${maxStepsPerRun})`,
        { riskLevel: tool.riskLevel, payloadHash, rawArgs: validatedArgs }
      );
    }

    const isIdempotentTool = tool.riskLevel === 'internal_write' || tool.riskLevel === 'external_send';
    let existingStepExec = null;

    // d. Idempotency check via ToolExecution for internal_write & external_send
    if (isIdempotentTool) {
      existingStepExec = await ToolExecution.findOne({
        runId,
        stepId: stepIdStr,
        toolName
      }).lean();

      if (existingStepExec) {
        if (existingStepExec.status === 'succeeded') {
          return { ok: true, data: existingStepExec.result };
        }
        if (existingStepExec.status === 'in_progress') {
          return await blockCall(
            'IN_PROGRESS',
            `Tool execution already in progress for step "${stepIdStr}"`,
            { riskLevel: tool.riskLevel, payloadHash, rawArgs: validatedArgs }
          );
        }
        if (existingStepExec.status === 'failed' && tool.riskLevel === 'external_send') {
          // Rule: For external_send, if a TIMEOUT or failure occurs after approval consumption,
          // the approval stays consumed and automatic retry is forbidden; a new approval is required.
          return await blockCall(
            'APPROVAL_REQUIRED',
            `Previous external_send failed (${existingStepExec.errorCode || 'FAILED'}); a new approval is required`,
            { riskLevel: tool.riskLevel, payloadHash, rawArgs: validatedArgs }
          );
        }
      }
    }

    // e. Policy checks for external_send before atomic claim/consumption
    let approvedRecord = null;
    let alreadySentEmails = [];

    if (tool.riskLevel === 'external_send') {
      const approvals = await Approval.find({
        runId,
        stepId: stepIdStr,
        toolName
      })
        .sort({ createdAt: -1 })
        .lean();

      approvedRecord = approvals.find((a) => a.status === 'approved') || null;
      if (!approvedRecord) {
        return await blockCall(
          'APPROVAL_REQUIRED',
          `Approved Approval required for run ${runId} step "${stepIdStr}"`,
          { riskLevel: tool.riskLevel, payloadHash, rawArgs: validatedArgs }
        );
      }

      if (approvedRecord.expiresAt && new Date(approvedRecord.expiresAt) <= new Date()) {
        await Approval.updateOne(
          { _id: approvedRecord._id, status: 'approved' },
          { $set: { status: 'invalidated' } }
        );
        return await blockCall(
          'APPROVAL_EXPIRED',
          `Approval ${approvedRecord._id} expired at ${new Date(approvedRecord.expiresAt).toISOString()}`,
          { riskLevel: tool.riskLevel, payloadHash, rawArgs: validatedArgs }
        );
      }

      if (approvedRecord.approvedPayloadHash !== payloadHash) {
        return await blockCall(
          'APPROVAL_MISMATCH',
          'Payload changed after approval (payloadHash mismatch); fresh approval required',
          { riskLevel: tool.riskLevel, payloadHash, rawArgs: validatedArgs }
        );
      }

      const emails = validatedArgs.recipients.map((r) => r.email);

      // In live mode, enforce LIVE_SEND_ALLOWED_PATTERN before allowlist lookup
      if (toolMode === 'live') {
        const patternRejected = emails.filter(
          (email) => !isEmailAllowedByPattern(email, liveSendAllowedPattern)
        );
        if (patternRejected.length > 0) {
          return await blockCall(
            'RECIPIENT_NOT_ALLOWED',
            `${patternRejected.length} recipient(s) blocked by LIVE_SEND_ALLOWED_PATTERN`,
            { riskLevel: tool.riskLevel, payloadHash, rawArgs: validatedArgs }
          );
        }
      }

      // Recipient allowlist check (Student DB in mock mode; Google Sheet in live mode)
      const allowedSet = await getAllowedEmailSet({
        runId,
        stepId: stepIdStr,
        actor,
        toolMode,
        recipientEmails: emails,
        liveAllowlistLoader
      });
      const disallowedCount = emails.filter((e) => !allowedSet.has(e)).length;

      if (disallowedCount > 0) {
        return await blockCall(
          'RECIPIENT_NOT_ALLOWED',
          `${disallowedCount} recipient(s) are not in the student master allowlist`,
          { riskLevel: tool.riskLevel, payloadHash, rawArgs: validatedArgs }
        );
      }

      // Max recipients cap
      if (validatedArgs.recipients.length > maxRecipients) {
        return await blockCall(
          'LIMIT_EXCEEDED',
          `Recipient count (${validatedArgs.recipients.length}) exceeds MAX_RECIPIENTS (${maxRecipients})`,
          { riskLevel: tool.riskLevel, payloadHash, rawArgs: validatedArgs }
        );
      }

      // Gather already-sent emails across prior partial/succeeded executions for this run
      const priorExecutions = await ToolExecution.find({
        runId,
        toolName,
        status: { $in: ['succeeded', 'partial'] }
      })
        .select('sentRawEmails')
        .lean();
      alreadySentEmails = [
        ...new Set(
          priorExecutions.flatMap((doc) => doc.sentRawEmails || []).map((e) => e.toLowerCase())
        )
      ];
    }

    // Atomically claim ToolExecution for internal_write & external_send
    if (isIdempotentTool) {
      if (existingStepExec?.status === 'partial') {
        const claimedPartial = await ToolExecution.findOneAndUpdate(
          { runId, stepId: stepIdStr, toolName, status: 'partial' },
          { $set: { status: 'in_progress', startedAt: new Date() } },
          { new: true }
        );
        if (!claimedPartial) {
          return await blockCall(
            'IN_PROGRESS',
            `Concurrent retry already in progress for step "${stepIdStr}"`,
            { riskLevel: tool.riskLevel, payloadHash, rawArgs: validatedArgs }
          );
        }
      } else {
        try {
          await ToolExecution.create({
            runId,
            stepId: stepIdStr,
            toolName,
            status: 'in_progress',
            startedAt: new Date()
          });
        } catch (claimErr) {
          if (claimErr?.code === 11000) {
            const raceDoc = await ToolExecution.findOne({
              runId,
              stepId: stepIdStr,
              toolName
            }).lean();

            if (raceDoc?.status === 'succeeded') {
              return { ok: true, data: raceDoc.result };
            }
            if (raceDoc?.status === 'in_progress') {
              return await blockCall(
                'IN_PROGRESS',
                `Concurrent execution in progress for step "${stepIdStr}"`,
                { riskLevel: tool.riskLevel, payloadHash, rawArgs: validatedArgs }
              );
            }
            return await blockCall(
              'APPROVAL_REQUIRED',
              `Execution record already failed or partial for step "${stepIdStr}"`,
              { riskLevel: tool.riskLevel, payloadHash, rawArgs: validatedArgs }
            );
          }
          throw claimErr;
        }
      }
    }

    // Atomically consume single-use Approval for external_send
    if (tool.riskLevel === 'external_send') {
      const nowForConsume = new Date();
      const consumed = await Approval.findOneAndUpdate(
        {
          _id: approvedRecord._id,
          runId,
          stepId: stepIdStr,
          status: 'approved',
          approvedPayloadHash: payloadHash,
          $or: [{ expiresAt: null }, { expiresAt: { $gt: nowForConsume } }]
        },
        {
          $set: {
            status: 'consumed',
            consumedAt: nowForConsume,
            consumedByWorker: String(actor)
          }
        },
        { new: true }
      );

      if (!consumed) {
        await ToolExecution.deleteOne({
          runId,
          stepId: stepIdStr,
          toolName,
          status: 'in_progress'
        });
        return await blockCall(
          'APPROVAL_REQUIRED',
          'Approval could not be consumed (already used or modified)',
          { riskLevel: tool.riskLevel, payloadHash, rawArgs: validatedArgs }
        );
      }
    }

    // f. Audit tool_call_started
    await recordAuditEvent({
      runId,
      stepId: stepIdStr,
      event: 'tool_call_started',
      phase: 'tool',
      toolName,
      riskLevel: tool.riskLevel,
      status: 'started',
      actor,
      payloadHash,
      rationale: `Starting ${toolName} (${tool.riskLevel})`,
      args: summarizeForAudit(validatedArgs)
    });

    // Resolve mode per channel (Telegram switches independently on TELEGRAM_MODE)
    let effectiveMode = toolMode;
    if (toolName === 'telegram.notifyCoordinator') {
      effectiveMode = telegramMode;
      if (effectiveMode === 'mock') {
        logger.info({ runId: String(runId), stepId: stepIdStr }, 'Telegram in mock mode');
      }
    }

    // g. Execute handler with AbortSignal and timeout
    const handler = effectiveMode === 'live' ? tool.liveHandler : tool.mockHandler;
    if (!handler) {
      const msg = `Live handler not implemented for tool "${toolName}"`;
      if (isIdempotentTool) {
        await ToolExecution.updateOne(
          { runId, stepId: stepIdStr, toolName },
          {
            $set: {
              status: 'failed',
              errorCode: 'NOT_IMPLEMENTED',
              errorMessage: msg,
              finishedAt: new Date()
            }
          }
        );
      }
      await recordAuditEvent({
        runId,
        stepId: stepIdStr,
        event: 'tool_call_failed',
        phase: 'tool',
        toolName,
        riskLevel: tool.riskLevel,
        status: 'failed',
        actor,
        payloadHash,
        rationale: msg,
        error: msg,
        errorCode: 'NOT_IMPLEMENTED',
        durationMs: Date.now() - startedAtMs
      });
      return fail('NOT_IMPLEMENTED', msg);
    }

    const controller = new AbortController();
    let timerId = null;
    let timedOut = false;

    const timeoutPromise = new Promise((_, reject) => {
      timerId = setTimeout(() => {
        timedOut = true;
        const timeoutErr = new Error(`Tool "${toolName}" timed out after ${timeoutMs}ms`);
        timeoutErr.code = 'TIMEOUT';
        controller.abort(timeoutErr);
        reject(timeoutErr);
      }, timeoutMs);
    });

    try {
      const rawResult = await Promise.race([
        Promise.resolve().then(() =>
          handler(validatedArgs, {
            runId,
            stepId: stepIdStr,
            actor,
            signal: controller.signal,
            alreadySentEmails
          })
        ),
        timeoutPromise
      ]);

      const durationMs = Date.now() - startedAtMs;
      const { _sentRawEmails = [], partial = false, ...publicResult } = rawResult || {};

      if (partial) {
        const partialMsg = `Partial send: ${publicResult.sentCount ?? 0} sent, ${publicResult.failed?.length ?? 0} failed`;
        if (isIdempotentTool) {
          await ToolExecution.updateOne(
            { runId, stepId: stepIdStr, toolName },
            {
              $set: {
                status: 'partial',
                result: publicResult,
                errorCode: 'PARTIAL_SEND',
                errorMessage: partialMsg,
                finishedAt: new Date()
              },
              ...(Array.isArray(_sentRawEmails) && _sentRawEmails.length > 0
                ? { $addToSet: { sentRawEmails: { $each: _sentRawEmails } } }
                : {})
            }
          );
        }

        await recordAuditEvent({
          runId,
          stepId: stepIdStr,
          event: 'tool_call_partial',
          phase: 'tool',
          toolName,
          riskLevel: tool.riskLevel,
          status: 'partial',
          actor,
          payloadHash,
          rationale: partialMsg,
          result: summarizeForAudit(publicResult),
          error: partialMsg,
          errorCode: 'PARTIAL_SEND',
          durationMs
        });

        logger.warn({ runId: String(runId), stepId: stepIdStr, toolName, durationMs }, partialMsg);
        return fail('PARTIAL_SEND', partialMsg, { data: publicResult });
      }

      if (isIdempotentTool) {
        await ToolExecution.updateOne(
          { runId, stepId: stepIdStr, toolName },
          {
            $set: {
              status: 'succeeded',
              result: publicResult,
              finishedAt: new Date()
            },
            ...(Array.isArray(_sentRawEmails) && _sentRawEmails.length > 0
              ? { $addToSet: { sentRawEmails: { $each: _sentRawEmails } } }
              : {})
          }
        );
      }

      // h. Audit tool_call_succeeded (masked output summary)
      await recordAuditEvent({
        runId,
        stepId: stepIdStr,
        event: 'tool_call_succeeded',
        phase: 'tool',
        toolName,
        riskLevel: tool.riskLevel,
        status: 'succeeded',
        actor,
        payloadHash,
        rationale: `Completed ${toolName} in ${durationMs}ms`,
        result: summarizeForAudit(publicResult),
        durationMs
      });

      logger.info({ runId: String(runId), stepId: stepIdStr, toolName, durationMs }, 'Tool call succeeded');
      return { ok: true, data: publicResult };
    } catch (execErr) {
      const durationMs = Date.now() - startedAtMs;
      const isTimeout = timedOut || execErr?.code === 'TIMEOUT' || execErr?.name === 'AbortError';
      const mappedErr =
        !isTimeout && (effectiveMode === 'live' || execErr?.status === 429)
          ? mapExternalError(execErr)
          : execErr;
      const errorCode = isTimeout
        ? 'TIMEOUT'
        : PRESERVED_ERROR_CODES.has(mappedErr?.code)
          ? mappedErr.code
          : 'EXECUTION_FAILED';
      const safeErrorMsg = maskPiiString(mappedErr?.message || execErr?.message || 'Tool execution failed');

      // Rule: For external_send, if a TIMEOUT occurs, mark ToolExecution as "failed"
      // with code TIMEOUT, keep the Approval consumed, and do NOT allow automatic retry
      // of the send; a new approval is required.
      if (isIdempotentTool) {
        await ToolExecution.updateOne(
          { runId, stepId: stepIdStr, toolName },
          {
            $set: {
              status: 'failed',
              errorCode,
              errorMessage: safeErrorMsg,
              finishedAt: new Date()
            }
          }
        );
      }

      // h. Audit tool_call_failed
      await recordAuditEvent({
        runId,
        stepId: stepIdStr,
        event: 'tool_call_failed',
        phase: 'tool',
        toolName,
        riskLevel: tool.riskLevel,
        status: 'failed',
        actor,
        payloadHash,
        rationale: safeErrorMsg,
        error: safeErrorMsg,
        errorCode,
        durationMs
      });

      logger.error(
        { runId: String(runId), stepId: stepIdStr, toolName, errorCode, errMessage: safeErrorMsg },
        'Tool call failed'
      );
      return fail(errorCode, safeErrorMsg);
    } finally {
      if (timerId) {
        clearTimeout(timerId);
      }
    }
  } catch (unexpectedErr) {
    const mappedUnexpected = toolMode === 'live' ? mapExternalError(unexpectedErr) : unexpectedErr;
    const errorCode = PRESERVED_ERROR_CODES.has(mappedUnexpected?.code)
      ? mappedUnexpected.code
      : 'EXECUTION_FAILED';
    const safeMsg = maskPiiString(mappedUnexpected?.message || 'Unexpected gateway error');
    try {
      await recordAuditEvent({
        runId,
        stepId: stepIdStr,
        event: 'tool_call_failed',
        phase: 'tool',
        toolName: String(toolName || ''),
        riskLevel: getToolDefinition(toolName)?.riskLevel || 'none',
        status: 'failed',
        actor,
        rationale: safeMsg,
        error: safeMsg,
        errorCode,
        durationMs: Date.now() - startedAtMs
      });
    } catch {
      // ignore secondary audit write error
    }
    logger.error({ runId: String(runId), stepId: stepIdStr, toolName, errorCode, errMessage: safeMsg }, 'Gateway error');
    return fail(errorCode, safeMsg);
  }
}
