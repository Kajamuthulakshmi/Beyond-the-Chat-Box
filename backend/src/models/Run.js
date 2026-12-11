import mongoose from 'mongoose';

export const RUN_STATUSES = [
  'queued',
  'understanding',
  'planning',
  'executing',
  'awaiting_approval',
  'needs_clarification',
  'completed',
  'failed',
  'cancelled'
];

const planStepSchema = new mongoose.Schema(
  {
    stepIndex: { type: Number, required: true },
    toolName: { type: String, required: true },
    args: { type: mongoose.Schema.Types.Mixed, default: {} },
    rationale: { type: String, default: '' },
    status: {
      type: String,
      enum: ['pending', 'running', 'completed', 'failed', 'skipped', 'awaiting_approval'],
      default: 'pending'
    }
  },
  { _id: false }
);

const runSchema = new mongoose.Schema(
  {
    circularId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Circular',
      required: true,
      index: true
    },
    coordinatorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true
    },
    status: {
      type: String,
      enum: RUN_STATUSES,
      default: 'queued',
      index: true
    },
    mode: {
      type: String,
      enum: ['mock', 'live'],
      default: 'mock'
    },
    // Atomic single-worker concurrency lease fields
    lockOwner: { type: String, default: null },
    lockedAt: { type: Date, default: null },
    lockExpiresAt: { type: Date, default: null, index: true },

    currentStepIndex: { type: Number, default: 0 },
    plan: { type: [planStepSchema], default: [] },
    observations: { type: [mongoose.Schema.Types.Mixed], default: [] },
    trackerTabName: { type: String, default: '' },
    pendingApprovalId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Approval',
      default: null
    },
    reminderJobId: { type: String, default: '' },

    extractedRules: { type: mongoose.Schema.Types.Mixed, default: null },
    eligibilitySummary: {
      totalStudents: { type: Number, default: 0 },
      eligibleCount: { type: Number, default: 0 },
      eligibleRollNos: { type: [String], default: [] },
      excludedSummary: { type: mongoose.Schema.Types.Mixed, default: {} }
    },

    appliedMemoryIds: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Memory' }],
      default: []
    },
    // Per-recipient idempotency keys (e.g., "initial:<email>", "reminder:<approvalId>:<email>")
    sentRecipientKeys: { type: [String], default: [] },

    llmCallsCount: { type: Number, default: 0 },
    stepsExecuted: { type: Number, default: 0 },

    shieldResult: {
      suspicious: { type: Boolean, default: false },
      reason: { type: String, default: '' },
      regexHits: { type: [String], default: [] }
    },

    clarificationReason: { type: String, default: '' },
    error: { type: String, default: '' },
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null }
  },
  { timestamps: true }
);

export const Run = mongoose.model('Run', runSchema);
