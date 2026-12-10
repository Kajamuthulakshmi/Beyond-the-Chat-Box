import mongoose from 'mongoose';

const circularSchema = new mongoose.Schema(
  {
    gmailMessageId: {
      type: String,
      required: true,
      unique: true,
      index: true
    },
    subject: { type: String, required: true },
    sender: { type: String, required: true },
    receivedAt: { type: Date, default: Date.now },
    rawText: { type: String, required: true },
    attachmentNames: { type: [String], default: [] },
    pdfText: { type: String, default: '' },
    extractedRules: { type: mongoose.Schema.Types.Mixed, default: null },
    status: {
      type: String,
      enum: ['pending', 'processed', 'flagged', 'failed'],
      default: 'pending',
      index: true
    },
    isSample: { type: Boolean, default: false },
    pollerClaimedAt: { type: Date, default: null },
    sampleCategory: {
      type: String,
      enum: ['clean', 'messy', 'pdf', 'ambiguous', 'prompt_injection', null],
      default: null
    },
    expectedRules: { type: mongoose.Schema.Types.Mixed, default: null }
  },
  { timestamps: true }
);

export const Circular = mongoose.model('Circular', circularSchema);
