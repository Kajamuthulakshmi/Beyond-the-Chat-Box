import { MockOutbox, Student } from '../../models/index.js';

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error(signal.reason?.message || 'Tool execution aborted due to timeout');
    err.name = 'AbortError';
    throw err;
  }
}

export async function readStudents({ batch } = {}, { signal } = {}) {
  throwIfAborted(signal);
  const query = batch !== undefined ? { batch } : {};
  const students = await Student.find(query).sort({ rollNo: 1 }).lean();
  return { students, count: students.length };
}

export async function createTrackerTab({ tabName, companyName, role }, { runId, stepId, signal } = {}) {
  throwIfAborted(signal);

  await MockOutbox.create({
    tool: 'sheets.createTrackerTab',
    runId,
    stepId: String(stepId),
    maskedPayload: { tabName, companyName, role },
    timestamp: new Date()
  });

  return {
    spreadsheetId: 'mock-tracker-sheet',
    tabName,
    created: true
  };
}

export async function appendTrackerRows({ tabName, rows }, { runId, stepId, signal } = {}) {
  throwIfAborted(signal);

  await MockOutbox.create({
    tool: 'sheets.appendTrackerRows',
    runId,
    stepId: String(stepId),
    maskedPayload: { tabName, rowCount: rows.length, rows },
    timestamp: new Date()
  });

  return {
    spreadsheetId: 'mock-tracker-sheet',
    tabName,
    appendedCount: rows.length
  };
}

export async function readTrackerRows({ tabName }, { signal } = {}) {
  throwIfAborted(signal);

  const entries = await MockOutbox.find({
    tool: 'sheets.appendTrackerRows',
    'maskedPayload.tabName': tabName
  })
    .sort({ timestamp: 1, _id: 1 })
    .lean();

  const rowMap = new Map();
  for (const entry of entries) {
    for (const row of entry.maskedPayload?.rows || []) {
      if (row?.rollNo) {
        rowMap.set(row.rollNo, row);
      }
    }
  }

  const rows = [...rowMap.values()];
  return {
    spreadsheetId: 'mock-tracker-sheet',
    tabName,
    rows,
    count: rows.length
  };
}
