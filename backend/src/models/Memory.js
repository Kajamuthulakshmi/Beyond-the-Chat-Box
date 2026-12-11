import mongoose from 'mongoose';

const memorySchema = new mongoose.Schema(
  {
    scope: {
      type: String,
      required: true,
      index: true,
      trim: true
    },
    company: {
      type: String,
      default: '',
      index: true,
      trim: true,
      lowercase: true
    },
    keywords: {
      type: [String],
      default: []
    },
    content: {
      type: String,
      required: true,
      trim: true
    },
    sourceRunId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Run',
      default: null
    },
    coordinatorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: null
    },
    active: {
      type: Boolean,
      default: true,
      index: true
    }
  },
  { timestamps: true }
);

export const Memory = mongoose.model('Memory', memorySchema);
