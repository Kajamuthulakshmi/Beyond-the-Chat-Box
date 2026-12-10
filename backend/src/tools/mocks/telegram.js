import { env } from '../../config/env.js';
import { MockOutbox } from '../../models/index.js';

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error(signal.reason?.message || 'Tool execution aborted due to timeout');
    err.name = 'AbortError';
    throw err;
  }
}

export async function notifyCoordinator(
  { message, severity = 'info', approvalId },
  { runId, stepId, signal } = {}
) {
  throwIfAborted(signal);

  // Always target the configured authorized coordinator chat ID (never accept chatId from args)
  const coordinatorTarget = env.TELEGRAM_COORDINATOR_CHAT_ID || 'mock-coordinator';

  await MockOutbox.create({
    tool: 'telegram.notifyCoordinator',
    runId,
    stepId: String(stepId),
    maskedPayload: {
      coordinatorTarget,
      severity,
      approvalId: approvalId || null,
      message
    },
    timestamp: new Date()
  });

  return {
    deliveredTo: coordinatorTarget,
    severity,
    messageId: `mock-tg-${stepId}`
  };
}
