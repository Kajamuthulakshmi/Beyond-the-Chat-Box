import mongoose from 'mongoose';
import { maskPii } from '../services/piiMasker.js';

const mockOutboxSchema = new mongoose.Schema(
  {
    tool: { type: String, required: true, index: true },
    runId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Run',
      required: true,
      index: true
    },
    stepId: { type: String, required: true },
    maskedPayload: { type: mongoose.Schema.Types.Mixed, required: true },
    timestamp: { type: Date, default: Date.now }
  },
  { timestamps: false }
);

// Guarantee MockOutbox payloads never persist raw PII
mockOutboxSchema.pre('save', function maskPayload(next) {
  if (this.maskedPayload !== null && this.maskedPayload !== undefined) {
    this.maskedPayload = maskPii(this.maskedPayload);
  }
  next();
});

export const MockOutbox = mongoose.model('MockOutbox', mockOutboxSchema);
