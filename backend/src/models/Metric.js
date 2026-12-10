import mongoose from 'mongoose';

const metricSchema = new mongoose.Schema(
  {
    dateKey: {
      type: String,
      required: true,
      unique: true,
      index: true
    },
    totalRuns: { type: Number, default: 0 },
    completedRuns: { type: Number, default: 0 },
    flaggedRuns: { type: Number, default: 0 },
    studentsReached: { type: Number, default: 0 },
    estimatedMinutesSaved: { type: Number, default: 0 },
    avgRunDurationMs: { type: Number, default: 0 },
    extractionAccuracyPct: { type: Number, default: 0 }
  },
  { timestamps: true }
);

export const Metric = mongoose.model('Metric', metricSchema);
