import { AuditEvent } from '../models/index.js';
import { maskPii, maskPiiString } from './piiMasker.js';

/**
 * Record an AuditEvent with guaranteed PII masking.
 */
export async function recordAuditEvent({
  runId = null,
  stepId = '',
  event = 'info',
  phase = 'tool',
  toolName = '',
  riskLevel = 'none',
  status = 'info',
  actor = 'system',
  actorId = '',
  actorRole = '',
  payloadHash = '',
  rationale = '',
  args = null,
  result = null,
  error = '',
  errorCode = '',
  llmMeta = null,
  durationMs = 0
}) {
  const numericStep = Number(stepId);
  const stepIndex = Number.isInteger(numericStep) ? numericStep : -1;

  return AuditEvent.create({
    runId,
    stepId: String(stepId ?? ''),
    stepIndex,
    event,
    phase,
    toolName,
    riskLevel,
    status,
    actor: String(actor || 'system'),
    actorId: actorId ? String(actorId) : '',
    actorRole: actorRole ? String(actorRole) : '',
    payloadHash: String(payloadHash || ''),
    rationale: maskPiiString(String(rationale || '')).slice(0, 400),
    maskedArgs: args !== null && args !== undefined ? maskPii(args) : null,
    maskedResult: result !== null && result !== undefined ? maskPii(result) : null,
    error: maskPiiString(String(error || '')),
    errorCode: String(errorCode || ''),
    llmMeta: llmMeta ? maskPii(llmMeta) : null,
    durationMs: Number(durationMs || 0),
    timestamp: new Date()
  });
}

/**
 * Fetch chronological audit events for a run (read-only).
 */
export async function getRunAuditTimeline(runId) {
  return AuditEvent.find({ runId }).sort({ timestamp: 1, _id: 1 }).lean();
}
