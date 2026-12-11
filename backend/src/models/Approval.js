import mongoose from 'mongoose';

const recipientPreviewSchema = new mongoose.Schema(
  {
    rollNo: { type: String, required: true },
    name: { type: String, required: true },
    email: { type: String, required: true }
  },
  { _id: false }
);

const approvalPayloadSchema = new mongoose.Schema(
  {
    subject: { type: String, required: true },
    bodyTemplate: { type: String, required: true },
    recipients: { type: [recipientPreviewSchema], default: [] }
  },
  { _id: false }
);

const approvalSchema = new mongoose.Schema(
  {
    runId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Run',
      required: true,
      index: true
    },
    stepId: { type: String, required: true, alias: 'stepIndex' },
    kind: {
      type: String,
      enum: ['initial', 'reminder'],
      default: 'initial'
    },
    toolName: { type: String, required: true },
    // Single-use lifecycle: pending -> approved -> consumed (atomically via findOneAndUpdate)
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected', 'consumed', 'invalidated'],
      default: 'pending',
      index: true
    },
    originalPayload: { type: approvalPayloadSchema, required: true },
    // SHA-256 over runId, stepIndex, toolName, subject, bodyTemplate, recipients
    originalPayloadHash: { type: String, required: true },

    editedPayload: { type: approvalPayloadSchema, default: null },
    approvedPayloadHash: { type: String, default: null },

    // Coordinator-safe approval summary & expiry for UI / Telegram preview
    summary: { type: mongoose.Schema.Types.Mixed, default: null },
    expiresAt: {
      type: Date,
      default: () => new Date(Date.now() + 48 * 60 * 60 * 1000)
    },
    processedCallbackIds: { type: [String], default: [] },
    editHistory: { type: [mongoose.Schema.Types.Mixed], default: [] },

    // Coordinator authentication & audit trail
    authorizedCoordinatorChatId: { type: String, default: '' },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    rejectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    editedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    decisionBy: {
      type: String,
      enum: ['telegram', 'dashboard', null],
      default: null
    },
    decisionActorId: { type: String, default: '' },
    decisionComment: { type: String, default: '' },
    decidedAt: { type: Date, default: null },

    // Atomic single-use consumption metadata
    consumedAt: { type: Date, default: null },
    consumedByWorker: { type: String, default: '' },

    telegramMessageId: { type: Number, default: null }
  },
  { timestamps: true }
);

approvalSchema.index({ runId: 1, stepId: 1, status: 1 });

export const Approval = mongoose.model('Approval', approvalSchema);
