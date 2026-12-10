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
