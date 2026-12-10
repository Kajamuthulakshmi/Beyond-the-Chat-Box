import mongoose from 'mongoose';

export const CANONICAL_BRANCHES = ['CSE', 'IT', 'ECE', 'EEE', 'MECH'];

const studentSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    rollNo: { type: String, required: true, unique: true, index: true },
    branch: {
      type: String,
      enum: CANONICAL_BRANCHES,
      required: true,
      index: true
    },
    branchRaw: { type: String, required: true },
    batch: { type: Number, required: true, index: true },
    cgpa: { type: Number, required: true, min: 0, max: 10 },
    standingArrears: { type: Number, required: true, min: 0 },
    historyOfArrears: { type: Number, default: 0, min: 0 },
    tenthPct: { type: Number, required: true, min: 0, max: 100 },
    twelfthPct: { type: Number, default: null, min: 0, max: 100 },
    diplomaPct: { type: Number, default: null, min: 0, max: 100 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    registeredCircularIds: { type: [String], default: [] }
  },
  { timestamps: true }
);

export const Student = mongoose.model('Student', studentSchema);
