import { planActions } from './llm.js';
import { toolRegistry } from '../tools/registry.js';

/**
 * Serialize registered tools into a safe metadata catalog for the planner LLM.
 * Handlers and internal secrets are never exposed.
 */
export function getToolCatalogForPlanner() {
  return Object.values(toolRegistry).map((tool) => {
    const shapeKeys = Object.keys(tool.inputSchema?.shape || {});
    return {
      name: tool.name,
      riskLevel: tool.riskLevel,
      description: tool.description,
      argsKeys: shapeKeys
    };
  });
}

/**
 * Deterministically hydrate student tracker rows and email recipients AFTER Gemini
 * produces the plan structure, so student PII is never sent to the LLM.
 */
export function materializePlanSteps({ plan, eligibleStudents = [] }) {
  const trackerRows = eligibleStudents.map((s) => ({
    rollNo: String(s.rollNo || '').trim(),
    name: String(s.name || '').trim(),
    branch: String(s.branch || '').trim(),
    cgpa: Number(s.cgpa ?? 0),
    status: 'Eligible'
  }));

  const recipients = eligibleStudents.map((s) => ({
    rollNo: String(s.rollNo || '').trim(),
    name: String(s.name || '').trim(),
    email: String(s.email || '').trim().toLowerCase()
  }));

  const materializedSteps = (plan.steps || []).map((step, idx) => {
    const nextStep = {
      ...step,
      stepId: step.stepId || `step-${idx}`,
      stepIndex: Number.isInteger(step.stepIndex) ? step.stepIndex : idx,
      args: { ...(step.args || {}) }
    };

    if (nextStep.toolName === 'sheets.appendTrackerRows' && trackerRows.length > 0) {
      nextStep.args = {
        tabName: nextStep.args.tabName || plan.trackerTabName,
        rows: trackerRows
      };
    }

    if (nextStep.toolName === 'gmail.sendEmail' && recipients.length > 0) {
      nextStep.args = {
        ...nextStep.args,
        recipients:
          Array.isArray(nextStep.args.recipients) && nextStep.args.recipients.length > 0
            ? nextStep.args.recipients
            : recipients
      };
    }

    return nextStep;
  });

  return {
    trackerTabName: plan.trackerTabName,
    rationale: plan.rationale,
    steps: materializedSteps
  };
}

/**
 * Generate a structured execution plan using Gemini through src/agent/llm.js,
 * incorporating trusted coordinator memories and deterministic eligibility counts.
 */
export async function generatePlan({
  runId = null,
  circular = {},
  extractedRules = {},
  eligibilitySummary = {},
  eligibleStudents = [],
  memories = [],
  llmOptions = {}
}) {
  const toolCatalog = getToolCatalogForPlanner();

  const res = await planActions({
    runId,
    stepId: 'plan-generate',
    circular,
    extractedRules,
    eligibilitySummary,
    toolCatalog,
    memories,
    ...llmOptions
  });

  if (!res.ok) {
    return res;
  }

  return {
    ok: true,
    data: materializePlanSteps({
      plan: res.data,
      eligibleStudents
    })
  };
}
