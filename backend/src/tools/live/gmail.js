import { google } from 'googleapis';
import pdfParse from 'pdf-parse/lib/pdf-parse.js';
import { env } from '../../config/env.js';
import { Circular } from '../../models/index.js';
import { getAuthorizedGoogleClient } from '../../integrations/googleAuth.js';
import {
  mapExternalError,
  sleepAbortable,
  throwIfAborted,
  withExternalRetry
} from '../../integrations/httpRetry.js';
import { maskPiiString } from '../../services/piiMasker.js';

function decodeBase64Url(data) {
  if (!data) return Buffer.alloc(0);
  const normalized = data.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(normalized, 'base64');
}

function encodeBase64Url(input) {
  return Buffer.from(input, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function getHeader(headers = [], name) {
  const target = name.toLowerCase();
  const found = headers.find((h) => String(h?.name || '').toLowerCase() === target);
  return found?.value || '';
}

function collectMimeParts(part, state = { plainTexts: [], htmlTexts: [], pdfParts: [], attachmentNames: [] }) {
  if (!part) return state;

  const mimeType = String(part.mimeType || '').toLowerCase();
  const filename = String(part.filename || '').trim();

  if (filename) {
    state.attachmentNames.push(filename);
  }

  if (mimeType === 'application/pdf' || filename.toLowerCase().endsWith('.pdf')) {
    state.pdfParts.push({
      filename: filename || 'attachment.pdf',
      attachmentId: part.body?.attachmentId || null,
      inlineData: part.body?.data || null
    });
  } else if (mimeType === 'text/plain' && part.body?.data) {
    state.plainTexts.push(decodeBase64Url(part.body.data).toString('utf8'));
  } else if (mimeType === 'text/html' && part.body?.data) {
    state.htmlTexts.push(decodeBase64Url(part.body.data).toString('utf8'));
  }

  if (Array.isArray(part.parts)) {
    for (const child of part.parts) {
      collectMimeParts(child, state);
    }
  }

  return state;
}

/**
 * Safely extract text from a PDF buffer without crashing gmail.getMessage on corrupt PDFs.
 * Copies into a standalone Uint8Array (byteOffset=0) so pdf-parse v1's bundled pdf.js
 * never reads past a pooled Node Buffer slice.
 */
export async function safeParsePdfBuffer(buffer) {
  try {
    const data = new Uint8Array(buffer);
    const parsed = await pdfParse(data);
    return { pdfText: (parsed?.text || '').trim(), pdfError: null };
  } catch (err) {
    return { pdfText: null, pdfError: err?.message || 'Failed to parse PDF buffer' };
  }
}

/**
 * Build a UTF-8 compliant RFC 2822 MIME message and return both raw text and base64url encoding.
 */
export function buildMimeMessage({ to, subject, body }) {
  const encodedSubject = `=?UTF-8?B?${Buffer.from(String(subject), 'utf8').toString('base64')}?=`;
  const lines = [
    `To: ${String(to).trim()}`,
    `Subject: ${encodedSubject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(String(body), 'utf8').toString('base64')
  ];
  const rawMime = lines.join('\r\n');
  return {
    rawMime,
    encodedRaw: encodeBase64Url(rawMime)
  };
}

function renderTemplate(template, recipient) {
  return String(template || '')
    .replace(/\{\{\s*name\s*\}\}/gi, recipient.name || '')
    .replace(/\{\{\s*rollNo\s*\}\}/gi, recipient.rollNo || '')
    .replace(/\{\{\s*email\s*\}\}/gi, recipient.email || '');
}

export async function listNewCirculars({ limit = 10 } = {}, { signal, authClient, gmailApi } = {}) {
  throwIfAborted(signal);
  const auth = authClient || getAuthorizedGoogleClient();
  const gmail = gmailApi || google.gmail({ version: 'v1', auth });

  const listRes = await withExternalRetry(
    () =>
      gmail.users.messages.list(
        {
          userId: 'me',
          q: env.GMAIL_POLL_QUERY,
          maxResults: limit
        },
        { signal }
      ),
    { signal }
  );

  const messages = listRes?.data?.messages || [];
  if (messages.length === 0) {
    return { circulars: [], count: 0 };
  }

  const ids = messages.map((m) => m.id).filter(Boolean);
  const existingDocs = await Circular.find({ gmailMessageId: { $in: ids } })
    .select('gmailMessageId')
    .lean();
  const existingSet = new Set(existingDocs.map((d) => d.gmailMessageId));

  const circulars = [];
  for (const id of ids) {
    if (existingSet.has(id)) continue;
    throwIfAborted(signal);

    const msgRes = await withExternalRetry(
      () =>
        gmail.users.messages.get(
          {
            userId: 'me',
            id,
            format: 'metadata',
            metadataHeaders: ['Subject', 'From', 'Date']
          },
          { signal }
        ),
      { signal }
    );

    const headers = msgRes?.data?.payload?.headers || [];
    const dateStr = getHeader(headers, 'Date');
    const parsedDate = dateStr ? new Date(dateStr) : new Date();

    circulars.push({
      gmailMessageId: id,
      subject: getHeader(headers, 'Subject') || '(No Subject)',
      sender: getHeader(headers, 'From') || '',
      receivedAt: Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate,
      attachmentNames: []
    });
  }

  return { circulars, count: circulars.length };
}

export async function getMessage({ gmailMessageId }, { signal, authClient, gmailApi } = {}) {
  throwIfAborted(signal);
  const auth = authClient || getAuthorizedGoogleClient();
  const gmail = gmailApi || google.gmail({ version: 'v1', auth });

  const msgRes = await withExternalRetry(
    () =>
      gmail.users.messages.get(
        {
          userId: 'me',
          id: gmailMessageId,
          format: 'full'
        },
        { signal }
      ),
    { signal }
  );

  const payload = msgRes?.data?.payload || {};
  const headers = payload.headers || [];
  const parts = collectMimeParts(payload);

  const rawText =
    parts.plainTexts.length > 0
      ? parts.plainTexts.join('\n').trim()
      : stripHtml(parts.htmlTexts.join('\n'));

  const pdfTextChunks = [];
  let firstPdfError = null;
  let hadPdf = parts.pdfParts.length > 0;

  for (const pdfPart of parts.pdfParts) {
    throwIfAborted(signal);
    let pdfBuffer = null;

    if (pdfPart.inlineData) {
      pdfBuffer = decodeBase64Url(pdfPart.inlineData);
    } else if (pdfPart.attachmentId) {
      const attRes = await withExternalRetry(
        () =>
          gmail.users.messages.attachments.get(
            {
              userId: 'me',
              messageId: gmailMessageId,
              id: pdfPart.attachmentId
            },
            { signal }
          ),
        { signal }
      );
      pdfBuffer = decodeBase64Url(attRes?.data?.data || '');
    }

    if (pdfBuffer && pdfBuffer.length > 0) {
      const { pdfText, pdfError } = await safeParsePdfBuffer(pdfBuffer);
      if (pdfText) {
        pdfTextChunks.push(pdfText);
      } else if (pdfError && !firstPdfError) {
        firstPdfError = pdfError;
      }
    }
  }

  const dateStr = getHeader(headers, 'Date');
  const parsedDate = dateStr ? new Date(dateStr) : new Date();

  return {
    gmailMessageId,
    subject: getHeader(headers, 'Subject') || '(No Subject)',
    sender: getHeader(headers, 'From') || '',
    receivedAt: Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate,
    rawText,
    pdfText: hadPdf ? (pdfTextChunks.length > 0 ? pdfTextChunks.join('\n\n') : null) : '',
    ...(firstPdfError ? { pdfError: firstPdfError } : {}),
    attachmentNames: parts.attachmentNames
  };
}

export async function sendEmail(
  { subject, bodyTemplate, recipients },
  {
    signal,
    authClient,
    gmailApi,
    alreadySentEmails = [],
    sendDelayMs = 150
  } = {}
) {
  throwIfAborted(signal);
  const auth = authClient || getAuthorizedGoogleClient();
  const gmail = gmailApi || google.gmail({ version: 'v1', auth });

  const alreadySentSet = new Set(alreadySentEmails.map((e) => String(e).trim().toLowerCase()));
  const toSend = recipients.filter((r) => !alreadySentSet.has(String(r.email).trim().toLowerCase()));

  const sent = [];
  const failed = [];
  const sentRawEmails = [];
  const messageIds = [];

  for (let i = 0; i < toSend.length; i++) {
    const recipient = toSend[i];

    // Stop sending immediately on abort/timeout
    if (signal?.aborted) {
      const remaining = toSend.slice(i);
      for (const rem of remaining) {
        failed.push({
          rollNo: rem.rollNo,
          name: rem.name,
          email: maskPiiString(rem.email),
          errorCode: 'TIMEOUT',
          message: 'Aborted due to timeout'
        });
      }
      break;
    }

    const body = renderTemplate(bodyTemplate, recipient);
    const { encodedRaw } = buildMimeMessage({
      to: recipient.email,
      subject,
      body
    });

    try {
      const sendRes = await withExternalRetry(
        () =>
          gmail.users.messages.send(
            {
              userId: 'me',
              requestBody: { raw: encodedRaw }
            },
            { signal }
          ),
        { signal }
      );

      const messageId = sendRes?.data?.id || `live-msg-${i + 1}`;
      sentRawEmails.push(recipient.email.toLowerCase());
      messageIds.push(messageId);
      sent.push({
        rollNo: recipient.rollNo,
        name: recipient.name,
        email: maskPiiString(recipient.email),
        messageId
      });
    } catch (err) {
      const mapped = mapExternalError(err);
      const code = mapped?.code || 'EXTERNAL_API_ERROR';
      failed.push({
        rollNo: recipient.rollNo,
        name: recipient.name,
        email: maskPiiString(recipient.email),
        errorCode: code,
        message: maskPiiString(mapped?.message || 'Send failed')
      });

      if (code === 'TIMEOUT' || mapped?.name === 'AbortError') {
        const remaining = toSend.slice(i + 1);
        for (const rem of remaining) {
          failed.push({
            rollNo: rem.rollNo,
            name: rem.name,
            email: maskPiiString(rem.email),
            errorCode: 'TIMEOUT',
            message: 'Aborted due to timeout'
          });
        }
        break;
      }
    }

    if (i < toSend.length - 1 && sendDelayMs > 0) {
      try {
        await sleepAbortable(sendDelayMs, signal);
      } catch {
        const remaining = toSend.slice(i + 1);
        for (const rem of remaining) {
          failed.push({
            rollNo: rem.rollNo,
            name: rem.name,
            email: maskPiiString(rem.email),
            errorCode: 'TIMEOUT',
            message: 'Aborted due to timeout'
          });
        }
        break;
      }
    }
  }

  if (failed.length > 0 && sent.length > 0) {
    return {
      partial: true,
      sentCount: sent.length,
      sent,
      failed,
      messageIds,
      _sentRawEmails: sentRawEmails
    };
  }

  if (failed.length > 0 && sent.length === 0) {
    const first = failed[0];
    const err = new Error(first.message || 'All email sends failed');
    err.code = first.errorCode || 'EXTERNAL_API_ERROR';
    throw err;
  }

  return {
    sentCount: sent.length,
    sent,
    failed: [],
    recipientEmails: sentRawEmails,
    messageIds,
    _sentRawEmails: sentRawEmails
  };
}
