import { env } from '../config/env.js';
import { recordAuditEvent } from '../services/audit.js';
import { getToolDefinition } from '../tools/registry.js';

function formatZodIssues(error) {
  return error.issues
    .map((issue) => {
      if (issue.code === 'unrecognized_keys') {
        return `unrecognized field(s): ${issue.keys.join(', ')}`;
      }
      const field = issue.path.length > 0 ? issue.path.join('.') : 'args';
      return `${field}: ${issue.message}`;
    })
    .join('; ');
}

/**
 * Deterministically validate every step in a generated execution plan before
 * any tool runs. Rejects unknown tools, invalid schemas, bypassed approvals,
 * unauthorized recipients, and plans exceeding run safety limits.
 */
export async function validatePlan({
  runId = null,
  plan,
  eligibleStudents = [],
  maxStepsPerRun = env.MAX_STEPS_PER_RUN,
  maxRecipients = env.MAX_RECIPIENTS,
  actor = 'plan-validator'
}) {
  const errors = [];

  const reject = async (code, message) => {
    if (runId) {
      await recordAuditEvent({
        runId,
        stepId: 'plan-validate',
        event: 'plan_rejected',
        phase: 'plan',
        toolName: 'planValidator',
        riskLevel: 'none',
        status: 'blocked',
        actor,
        rationale: message,
        error: message,
        errorCode: code
      });
    }
    return {
      ok: false,
      error: {
        code,
        message,
        errors: errors.length > 0 ? errors : [message]
      }
    };
  };

  if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) {
    errors.push('Plan must contain a non-empty steps array');
    return reject('INVALID_PLAN', errors[0]);
  }

  // Reserve room for internal agent reads/notifications alongside planned steps
  if (plan.steps.length > maxStepsPerRun) {
    errors.push(`Plan step count (${plan.steps.length}) exceeds MAX_STEPS_PER_RUN (${maxStepsPerRun})`);
    return reject('LIMIT_EXCEEDED', errors[0]);
  }

  const eligibleEmailSet = new Set(
    (eligibleStudents || []).map((s) => String(s?.email || '').trim().toLowerCase()).filter(Boolean)
  );
  const seenStepIndices = new Set();

  for (let idx = 0; idx < plan.steps.length; idx++) {
    const step = plan.steps[idx];
    const stepLabel = `step[${idx}] (${step?.toolName || 'unknown'})`;

    if (!Number.isInteger(step?.stepIndex) || seenStepIndices.has(step.stepIndex)) {
      errors.push(`${stepLabel}: invalid or duplicate stepIndex`);
      return reject('INVALID_PLAN', errors[0]);
    }
    seenStepIndices.add(step.stepIndex);

    if (!step.rationale || !String(step.rationale).trim()) {
      errors.push(`${stepLabel}: missing rationale`);
      return reject('INVALID_PLAN', errors[0]);
    }

    // 1. Tool must exist in central registry
    const tool = getToolDefinition(step.toolName);
    if (!tool) {
      errors.push(`${stepLabel}: unknown tool "${step?.toolName}"`);
      return reject('TOOL_NOT_FOUND', errors[0]);
    }

    // 2. Validate tool args against its strict Zod schema
    const parsedArgs = tool.inputSchema.safeParse(step.args);
    if (!parsedArgs.success) {
      errors.push(`${stepLabel}: invalid args (${formatZodIssues(parsedArgs.error)})`);
      return reject('VALIDATION_FAILED', errors[0]);
    }

    // 3. Enforce approval gate & deterministic recipient guard for external_send tools
    if (tool.riskLevel === 'external_send') {
      if (step.requiresApproval !== true) {
        errors.push(`${stepLabel}: external_send step must declare requiresApproval=true`);
        return reject('APPROVAL_REQUIRED', errors[0]);
      }

      if (eligibleEmailSet.size === 0) {
        errors.push(`${stepLabel}: cannot schedule external_send when 0 students are eligible`);
        return reject('INVALID_PLAN', errors[0]);
      }

      const recipients = parsedArgs.data.recipients || [];
      if (recipients.length > maxRecipients) {
        errors.push(`${stepLabel}: recipient count (${recipients.length}) exceeds MAX_RECIPIENTS (${maxRecipients})`);
        return reject('LIMIT_EXCEEDED', errors[0]);
      }

      const nonEligibleCount = recipients.filter(
        (r) => !eligibleEmailSet.has(String(r.email || '').trim().toLowerCase())
      ).length;
      if (nonEligibleCount > 0) {
        errors.push(
          `${stepLabel}: ${nonEligibleCount} recipient(s) are not in the deterministically eligible list`
        );
        return reject('RECIPIENT_NOT_ALLOWED', errors[0]);
      }
    }
  }

  if (runId) {
    await recordAuditEvent({
      runId,
      stepId: 'plan-validate',
      event: 'plan_created',
      phase: 'plan',
      toolName: 'planValidator',
      riskLevel: 'none',
      status: 'succeeded',
      actor,
      rationale: plan.rationale || `Validated ${plan.steps.length}-step execution plan.`,
      result: {
        trackerTabName: plan.trackerTabName,
        stepCount: plan.steps.length,
        tools: plan.steps.map((s) => s.toolName)
      }
    });
  }

  return { ok: true, plan };
}
