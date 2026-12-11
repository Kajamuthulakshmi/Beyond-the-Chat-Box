import mongoose from 'mongoose';
import { maskPii, maskPiiString } from '../services/piiMasker.js';

const auditEventSchema = new mongoose.Schema(
  {
    runId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Run',
      default: null,
      index: true
    },
    stepId: { type: String, default: '' },
    stepIndex: { type: Number, default: -1 },
    event: {
      type: String,
      enum: [
        'tool_call_started',
        'tool_call_succeeded',
        'tool_call_partial',
        'tool_call_failed',
        'tool_call_blocked',
        'allowlist_lookup',
        'llm_call',
        'plan_created',
        'plan_rejected',
        'run_state_changed',
        'approval_requested',
        'approval_edited',
        'approval_approved',
        'approval_rejected',
        'approval_expired',
        'approval_blocked',
        'reminder_scheduled',
        'memory_applied',
        'memory_saved',
        'memory_edited',
        'memory_deactivated',
        'memory_reactivated',
        'shield_flagged',
        'login_succeeded',
        'login_failed',
        'logout',
        'info'
      ],
      default: 'info',
      index: true
    },
    phase: {
      type: String,
      enum: ['shield', 'extract', 'memory', 'plan', 'tool', 'approval', 'reminder', 'auth', 'system'],
      required: true
    },
    toolName: { type: String, default: '' },
    actor: { type: String, default: 'system' },
    actorId: { type: String, default: '' },
    actorRole: { type: String, default: '' },
    payloadHash: { type: String, default: '' },
    errorCode: { type: String, default: '' },
    llmMeta: { type: mongoose.Schema.Types.Mixed, default: null },
    riskLevel: {
      type: String,
      enum: ['read', 'internal_write', 'external_send', 'none'],
      default: 'none'
    },
    status: {
      type: String,
      enum: ['started', 'succeeded', 'partial', 'blocked', 'failed', 'info'],
      required: true
    },
    // Short 1-2 sentence rationale (never raw chain-of-thought)
    rationale: { type: String, default: '', maxlength: 400 },
    maskedArgs: { type: mongoose.Schema.Types.Mixed, default: null },
    maskedResult: { type: mongoose.Schema.Types.Mixed, default: null },
    error: { type: String, default: '' },
    durationMs: { type: Number, default: 0 },
    timestamp: { type: Date, default: Date.now, index: true }
  },
  { timestamps: false }
);

// Guarantee PII masking on MongoDB audit records before saving.
auditEventSchema.pre('save', function maskFields(next) {
  if (this.actorId && /@/.test(this.actorId)) {
    this.actorId = maskPiiString(this.actorId);
  }
  if (this.actor && /@/.test(this.actor)) {
    this.actor = maskPiiString(this.actor);
  }
  if (this.maskedArgs !== null && this.maskedArgs !== undefined) {
    this.maskedArgs = maskPii(this.maskedArgs);
  }
  if (this.maskedResult !== null && this.maskedResult !== undefined) {
    this.maskedResult = maskPii(this.maskedResult);
  }
  if (this.error) {
    this.error = maskPii(this.error);
  }
  if (this.rationale) {
    this.rationale = maskPii(this.rationale);
  }
  next();
});

export const AuditEvent = mongoose.model('AuditEvent', auditEventSchema);
