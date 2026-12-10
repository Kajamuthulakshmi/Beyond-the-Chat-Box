import mongoose from 'mongoose';

const toolExecutionSchema = new mongoose.Schema(
  {
    runId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Run',
      required: true,
      index: true
    },
    stepId: {
      type: String,
      required: true,
      trim: true
    },
    toolName: {
      type: String,
      required: true,
      trim: true
    },
    status: {
      type: String,
      enum: ['in_progress', 'succeeded', 'partial', 'failed'],
      required: true,
      default: 'in_progress'
    },
    // Raw unmasked tool result for idempotent replay; never exposed in audit logs or public APIs
    result: {
      type: mongoose.Schema.Types.Mixed,
      default: null
    },
    // Raw sent recipient emails for partial send recovery (so retries NEVER resend to already-sent recipients)
    sentRawEmails: {
      type: [String],
      default: []
    },
    errorCode: { type: String, default: '' },
    errorMessage: { type: String, default: '' },
    startedAt: { type: Date, default: Date.now },
    finishedAt: { type: Date, default: null }
  },
  { timestamps: false }
);

toolExecutionSchema.index({ runId: 1, stepId: 1, toolName: 1 }, { unique: true });

export const ToolExecution = mongoose.model('ToolExecution', toolExecutionSchema);
