import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { Approval, AuditEvent, Student, ToolExecution } from '../models/index.js';
import { recordAuditEvent } from '../services/audit.js';
import { computeApprovalPayloadHash, normalizeRecipients } from '../services/payloadHash.js';
import { maskPiiString } from '../services/piiMasker.js';
import { getToolDefinition } from './registry.js';

const DEFAULT_TIMEOUT_MS = 15000;

function fail(code, message) {
  return { ok: false, error: { code, message } };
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
  maxStepsPerRun = env.MAX_STEPS_PER_RUN,
  maxRecipients = env.MAX_RECIPIENTS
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
        args: rawArgs,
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

    // d. Idempotency check via ToolExecution for internal_write & external_send
    if (isIdempotentTool) {
      const existing = await ToolExecution.findOne({
        runId,
        stepId: stepIdStr,
        toolName
      }).lean();

      if (existing) {
        if (existing.status === 'succeeded') {
          return { ok: true, data: existing.result };
        }
        if (existing.status === 'in_progress') {
          return await blockCall(
            'IN_PROGRESS',
            `Tool execution already in progress for step "${stepIdStr}"`,
            { riskLevel: tool.riskLevel, payloadHash, rawArgs: validatedArgs }
          );
        }
        if (existing.status === 'failed' && tool.riskLevel === 'external_send') {
          // Rule: For external_send, if a TIMEOUT or failure occurs after approval consumption,
          // the approval stays consumed and automatic retry is forbidden; a new approval is required.
          return await blockCall(
            'APPROVAL_REQUIRED',
            `Previous external_send failed (${existing.errorCode || 'FAILED'}); a new approval is required`,
            { riskLevel: tool.riskLevel, payloadHash, rawArgs: validatedArgs }
          );
        }
      }
    }

    // e. Policy checks for external_send before atomic claim/consumption
    let approvedRecord = null;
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

      if (approvedRecord.approvedPayloadHash !== payloadHash) {
        return await blockCall(
          'APPROVAL_MISMATCH',
          'Payload changed after approval (payloadHash mismatch); fresh approval required',
          { riskLevel: tool.riskLevel, payloadHash, rawArgs: validatedArgs }
        );
      }

      // Recipient allowlist check against Student collection
      const emails = validatedArgs.recipients.map((r) => r.email);
      const allowedStudents = await Student.find({ email: { $in: emails } })
        .select('email')
        .lean();
      const allowedSet = new Set(allowedStudents.map((s) => s.email.toLowerCase()));
      const disallowedCount = emails.filter((e) => !allowedSet.has(e)).length;

      if (disallowedCount > 0) {
        return await blockCall(
          'RECIPIENT_NOT_ALLOWED',
          `${disallowedCount} recipient(s) are not in the Student master allowlist`,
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
    }

    // Atomically claim ToolExecution for internal_write & external_send
    if (isIdempotentTool) {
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
            `Execution record already failed for step "${stepIdStr}"`,
            { riskLevel: tool.riskLevel, payloadHash, rawArgs: validatedArgs }
          );
        }
        throw claimErr;
      }
    }

    // Atomically consume single-use Approval for external_send
    if (tool.riskLevel === 'external_send') {
      const consumed = await Approval.findOneAndUpdate(
        {
          _id: approvedRecord._id,
          runId,
          stepId: stepIdStr,
          status: 'approved',
          approvedPayloadHash: payloadHash
        },
        {
          $set: {
            status: 'consumed',
            consumedAt: new Date(),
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
      args: validatedArgs
    });

    // g. Execute handler with AbortSignal and timeout
    const handler = toolMode === 'live' ? tool.liveHandler : tool.mockHandler;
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
            signal: controller.signal
          })
        ),
        timeoutPromise
      ]);

      const durationMs = Date.now() - startedAtMs;

      if (isIdempotentTool) {
        await ToolExecution.updateOne(
          { runId, stepId: stepIdStr, toolName },
          {
            $set: {
              status: 'succeeded',
              result: rawResult,
              finishedAt: new Date()
            }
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
        result: rawResult,
        durationMs
      });

      logger.info({ runId: String(runId), stepId: stepIdStr, toolName, durationMs }, 'Tool call succeeded');
      return { ok: true, data: rawResult };
    } catch (execErr) {
      const durationMs = Date.now() - startedAtMs;
      const isTimeout = timedOut || execErr?.code === 'TIMEOUT' || execErr?.name === 'AbortError';
      const errorCode = isTimeout ? 'TIMEOUT' : 'EXECUTION_FAILED';
      const safeErrorMsg = maskPiiString(execErr?.message || 'Tool execution failed');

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
    const safeMsg = maskPiiString(unexpectedErr?.message || 'Unexpected gateway error');
    logger.error({ runId: String(runId), stepId: stepIdStr, toolName, errMessage: safeMsg }, 'Gateway error');
    return fail('EXECUTION_FAILED', safeMsg);
  }
}
