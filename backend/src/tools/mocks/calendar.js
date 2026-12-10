import { MockOutbox } from '../../models/index.js';

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error(signal.reason?.message || 'Tool execution aborted due to timeout');
    err.name = 'AbortError';
    throw err;
  }
}

export async function createEvent({ title, startIso, endIso, description = '' }, { runId, stepId, signal } = {}) {
  throwIfAborted(signal);

  await MockOutbox.create({
    tool: 'calendar.createEvent',
    runId,
    stepId: String(stepId),
    maskedPayload: { title, startIso, endIso, description },
    timestamp: new Date()
  });

  return {
    eventId: `mock-cal-${stepId}`,
    title,
    startIso,
    endIso
  };
}
