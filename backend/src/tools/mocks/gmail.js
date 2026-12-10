import { Circular, MockOutbox } from '../../models/index.js';

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error(signal.reason?.message || 'Tool execution aborted due to timeout');
    err.name = 'AbortError';
    throw err;
  }
}

export async function listNewCirculars({ limit = 10 }, { signal } = {}) {
  throwIfAborted(signal);
  const docs = await Circular.find({ status: 'pending' })
    .sort({ receivedAt: 1 })
    .limit(limit)
    .select('gmailMessageId subject sender receivedAt attachmentNames')
    .lean();
  return { circulars: docs, count: docs.length };
}

export async function getMessage({ gmailMessageId }, { signal } = {}) {
  throwIfAborted(signal);
  const doc = await Circular.findOne({ gmailMessageId }).lean();
  if (!doc) {
    throw new Error(`Circular message not found: ${gmailMessageId}`);
  }
  return {
    gmailMessageId: doc.gmailMessageId,
    subject: doc.subject,
    sender: doc.sender,
    receivedAt: doc.receivedAt,
    rawText: doc.rawText,
    pdfText: doc.pdfText,
    attachmentNames: doc.attachmentNames
  };
}

export async function sendEmail({ subject, bodyTemplate, recipients }, { runId, stepId, signal } = {}) {
  // Check AbortSignal before performing any side effect (writing to MockOutbox)
  throwIfAborted(signal);

  await MockOutbox.create({
    tool: 'gmail.sendEmail',
    runId,
    stepId: String(stepId),
    maskedPayload: {
      subject,
      bodyTemplate,
      recipientCount: recipients.length,
      recipients
    },
    timestamp: new Date()
  });

  return {
    sentCount: recipients.length,
    recipientEmails: recipients.map((r) => r.email),
    messageIds: recipients.map((_, idx) => `mock-email-${stepId}-${idx + 1}`)
  };
}
