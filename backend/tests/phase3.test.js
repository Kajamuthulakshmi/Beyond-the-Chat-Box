import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { parseEnv } from '../src/config/env.js';
import { assertTestDatabase, connectDB, disconnectDB } from '../src/config/db.js';
import {
  Approval,
  AuditEvent,
  Circular,
  MockOutbox,
  Run,
  Student,
  ToolExecution
} from '../src/models/index.js';
import { isEmailAllowedByPattern } from '../src/services/allowlistPattern.js';
import { computeApprovalPayloadHash } from '../src/services/payloadHash.js';
import { maskPii } from '../src/services/piiMasker.js';
import { getAuthorizedGoogleClient } from '../src/integrations/googleAuth.js';
import { executeTool, clearLiveAllowlistCache } from '../src/tools/gateway.js';
import { toolRegistry } from '../src/tools/registry.js';
import * as liveGmail from '../src/tools/live/gmail.js';
import * as liveSheets from '../src/tools/live/sheets.js';
import * as liveCalendar from '../src/tools/live/calendar.js';
import * as liveTelegram from '../src/tools/live/telegram.js';
import { withExternalRetry } from '../src/integrations/httpRetry.js';
import { createApp } from '../src/app.js';
import {
  createOAuthCallbackHandler,
  formatBindError,
  parseRedirectUri,
  startOAuthServer
} from '../src/scripts/googleOAuth.js';
import { runSendCheck } from '../src/scripts/checkIntegrations.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_PDF_PATH = path.resolve(__dirname, 'fixtures/sample-circular.pdf');

let mongoServer;
let sampleCircular;

function b64url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

async function cleanCollections() {
  assertTestDatabase(mongoose.connection.name);
  await Promise.all([
    Run.deleteMany({}),
    Approval.deleteMany({}),
    AuditEvent.deleteMany({}),
    ToolExecution.deleteMany({}),
    MockOutbox.deleteMany({}),
    Circular.deleteMany({}),
    Student.deleteMany({})
  ]);
}

beforeAll(async () => {
  const testDbName = process.env.MONGODB_DB_NAME;
  assertTestDatabase(testDbName);

  if (process.env.MONGODB_TEST_URI) {
    await connectDB(process.env.MONGODB_TEST_URI, { dbName: testDbName });
  } else {
    mongoServer = await MongoMemoryServer.create();
    await connectDB(mongoServer.getUri(), { dbName: testDbName });
  }
  await cleanCollections();
});

beforeEach(async () => {
  clearLiveAllowlistCache();
  await cleanCollections();
  sampleCircular = await Circular.create({
    gmailMessageId: 'existing-msg-1',
    subject: 'Existing Sample',
    sender: 'hr@example.com',
    rawText: 'Existing body',
    status: 'pending'
  });
});

afterAll(async () => {
  if (mongoose.connection.readyState === 1) {
    await cleanCollections();
  }
  await disconnectDB();
  if (mongoServer) {
    await mongoServer.stop();
  }
});

describe('Phase 3: Live Google & Telegram Integrations + Safety', () => {
  it('allows TOOL_MODE=live + TELEGRAM_MODE=mock to start without Telegram credentials', () => {
    const cfg = parseEnv({
      NODE_ENV: 'development',
      TOOL_MODE: 'live',
      TELEGRAM_MODE: 'mock',
      MONGODB_URI: 'mongodb+srv://user:pass@cluster.mongodb.net/placementpilot',
      GOOGLE_CLIENT_ID: 'client-id',
      GOOGLE_CLIENT_SECRET: 'client-secret',
      GOOGLE_MASTER_SHEET_ID: 'sheet-id',
      SEED_EMAIL_BASE: 'myname@gmail.com',
      JWT_SECRET: 'placementpilot-vitest-only-jwt-secret-32chars'
    });

    expect(cfg.TOOL_MODE).toBe('live');
    expect(cfg.TELEGRAM_MODE).toBe('mock');
    expect(cfg.LIVE_SEND_ALLOWED_PATTERN).toBe('myname+*@gmail.com');

    expect(() =>
      parseEnv({
        NODE_ENV: 'development',
        TOOL_MODE: 'mock',
        TELEGRAM_MODE: 'live',
        JWT_SECRET: 'placementpilot-vitest-only-jwt-secret-32chars'
      })
    ).toThrow(/TELEGRAM_BOT_TOKEN is required when TELEGRAM_MODE=live/);
  });

  it('matches LIVE_SEND_ALLOWED_PATTERN glob safely and blocks lookalike domains', () => {
    const pattern = 'myname+*@gmail.com';
    expect(isEmailAllowedByPattern('myname+21cse001@gmail.com', pattern)).toBe(true);
    expect(isEmailAllowedByPattern('  MYNAME+21CSE001@GMAIL.COM  ', pattern)).toBe(true);
    expect(isEmailAllowedByPattern('myname@gmail.com.evil.com', pattern)).toBe(false);
    expect(isEmailAllowedByPattern('other+x@gmail.com', pattern)).toBe(false);
    expect(isEmailAllowedByPattern('myname+x@gmail.co', pattern)).toBe(false);
  });

  it('builds UTF-8 MIME messages and parses Gmail HTML fallback + PDF attachments safely', async () => {
    const mime = liveGmail.buildMimeMessage({
      to: 'student@example.com',
      subject: 'Drive Invite — Phase 3 ✅',
      body: 'Hello Aarav,\nApply now.'
    });
    expect(mime.rawMime).toContain('To: student@example.com');
    expect(mime.rawMime).toContain('Subject: =?UTF-8?B?');
    expect(mime.rawMime).toContain('Content-Type: text/plain; charset="UTF-8"');

    const pdfBuf = fs.readFileSync(SAMPLE_PDF_PATH);
    const mockGmailApi = {
      users: {
        messages: {
          list: vi.fn().mockResolvedValue({
            data: {
              messages: [{ id: 'existing-msg-1' }, { id: 'new-msg-2' }]
            }
          }),
          get: vi.fn().mockImplementation(async ({ id, format }) => {
            if (format === 'metadata') {
              return {
                data: {
                  payload: {
                    headers: [
                      { name: 'Subject', value: 'Nimbus Drive' },
                      { name: 'From', value: 'hr@nimbus.example.com' },
                      { name: 'Date', value: '2026-12-10T10:00:00Z' }
                    ]
                  }
                }
              };
            }
            return {
              data: {
                payload: {
                  headers: [
                    { name: 'Subject', value: 'Nimbus Drive' },
                    { name: 'From', value: 'hr@nimbus.example.com' }
                  ],
                  parts: [
                    {
                      mimeType: 'text/html',
                      body: { data: b64url('<p>Hello <b>Students</b></p>') }
                    },
                    {
                      filename: 'JD.pdf',
                      mimeType: 'application/pdf',
                      body: { attachmentId: 'att-1' }
                    }
                  ]
                }
              }
            };
          }),
          attachments: {
            get: vi.fn().mockResolvedValue({
              data: { data: b64url(pdfBuf) }
            })
          }
        }
      }
    };

    const listed = await liveGmail.listNewCirculars({ limit: 5 }, { gmailApi: mockGmailApi, authClient: {} });
    // existing-msg-1 is skipped because it already exists in Circular
    expect(listed.count).toBe(1);
    expect(listed.circulars[0].gmailMessageId).toBe('new-msg-2');

    const msg = await liveGmail.getMessage({ gmailMessageId: 'new-msg-2' }, { gmailApi: mockGmailApi, authClient: {} });
    expect(msg.rawText).toBe('Hello  Students');
    expect(msg.attachmentNames).toEqual(['JD.pdf']);
    expect(msg.pdfText).toContain('Eligibility: CGPA 7.0');
  });

  it('returns { pdfText: null, pdfError } without crashing on an invalid or corrupt PDF attachment', async () => {
    const mockGmailApi = {
      users: {
        messages: {
          get: vi.fn().mockResolvedValue({
            data: {
              payload: {
                headers: [
                  { name: 'Subject', value: 'Corrupt PDF Test' },
                  { name: 'From', value: 'hr@nimbus.example.com' }
                ],
                parts: [
                  {
                    mimeType: 'text/plain',
                    body: { data: b64url('Circular body text') }
                  },
                  {
                    filename: 'corrupt.pdf',
                    mimeType: 'application/pdf',
                    body: { attachmentId: 'att-corrupt' }
                  }
                ]
              }
            }
          }),
          attachments: {
            get: vi.fn().mockResolvedValue({
              data: { data: b64url(Buffer.from('not-a-valid-pdf-file')) }
            })
          }
        }
      }
    };

    const brokenMsg = await liveGmail.getMessage(
      { gmailMessageId: 'corrupt-msg-1' },
      { gmailApi: mockGmailApi, authClient: {} }
    );
    expect(brokenMsg.rawText).toBe('Circular body text');
    expect(brokenMsg.pdfText).toBeNull();
    expect(typeof brokenMsg.pdfError).toBe('string');
    expect(brokenMsg.pdfError.length).toBeGreaterThan(0);
  });

  it('validates Google Sheet student rows with Zod and reports invalid rows without crashing', async () => {
    const mockSheetsApi = {
      spreadsheets: {
        values: {
          get: vi.fn().mockResolvedValue({
            data: {
              values: [
                ['rollNo', 'name', 'branch', 'batch', 'cgpa', 'standingArrears', 'tenthPct', 'twelfthPct', 'email'],
                ['22CSE001', 'Aarav', 'CSE', '2026', '8.5', '0', '90', '88', 'myname+22cse001@gmail.com'],
                ['22BAD002', 'Bad Row', 'INVALID_BRANCH', '2026', '15', '0', '90', '88', 'not-an-email']
              ]
            }
          })
        }
      }
    };

    const res = await liveSheets.readStudents({}, { sheetsApi: mockSheetsApi, authClient: {}, spreadsheetId: 's1', range: 'Students!A1:I' });
    expect(res.count).toBe(1);
    expect(res.students[0].rollNo).toBe('22CSE001');
    expect(res.invalidRows).toHaveLength(1);
    expect(res.invalidRows[0].rowNumber).toBe(3);
  });

  it('retries 429 then succeeds, and maps 401 to AUTH_FAILED through gateway', async () => {
    let attempts = 0;
    const retried = await withExternalRetry(
      async () => {
        attempts++;
        if (attempts < 2) {
          const err = new Error('Too Many Requests');
          err.status = 429;
          throw err;
        }
        return 'ok-after-retry';
      },
      { baseDelayMs: 5 }
    );
    expect(retried).toBe('ok-after-retry');
    expect(attempts).toBe(2);

    const run = await Run.create({ circularId: sampleCircular._id, status: 'executing', mode: 'live' });
    const origLive = toolRegistry['calendar.createEvent'].liveHandler;
    toolRegistry['calendar.createEvent'].liveHandler = async (args, ctx) => {
      const mockCalendarApi = {
        events: {
          insert: vi.fn().mockRejectedValue(Object.assign(new Error('Invalid Credentials'), { status: 401 }))
        }
      };
      return liveCalendar.createEvent(args, { ...ctx, calendarApi: mockCalendarApi, authClient: {} });
    };

    try {
      const res = await executeTool({
        runId: run._id,
        stepId: 'live-401',
        toolName: 'calendar.createEvent',
        args: {
          title: 'Test Event',
          startIso: '2026-12-20T10:00:00Z',
          endIso: '2026-12-20T11:00:00Z'
        },
        toolMode: 'live'
      });

      expect(res.ok).toBe(false);
      expect(res.error.code).toBe('AUTH_FAILED');
      expect(res.error.message).toContain('npm run google:auth');
    } finally {
      toolRegistry['calendar.createEvent'].liveHandler = origLive;
    }
  });

  it('enforces live sheet allowlist (with allowlist_lookup audit) and LIVE_SEND_ALLOWED_PATTERN in gateway', async () => {
    const run = await Run.create({ circularId: sampleCircular._id, status: 'executing', mode: 'live' });
    const liveAllowlistLoader = vi.fn().mockResolvedValue([
      'myname+22cse001@gmail.com',
      'outsider@otherdomain.com'
    ]);

    // Case 1: outsider@otherdomain.com is in sheet, but blocked by LIVE_SEND_ALLOWED_PATTERN
    const blockedRecipients = [
      { rollNo: '22CSE999', name: 'Outsider', email: 'outsider@otherdomain.com' }
    ];
    const hash1 = computeApprovalPayloadHash({
      runId: run._id,
      stepId: 'live-pattern-block',
      toolName: 'gmail.sendEmail',
      subject: 'Drive',
      bodyTemplate: 'Hi',
      recipients: blockedRecipients
    });
    await Approval.create({
      runId: run._id,
      stepId: 'live-pattern-block',
      toolName: 'gmail.sendEmail',
      status: 'approved',
      originalPayload: { subject: 'Drive', bodyTemplate: 'Hi', recipients: blockedRecipients },
      originalPayloadHash: hash1,
      approvedPayloadHash: hash1
    });

    const patternBlockRes = await executeTool({
      runId: run._id,
      stepId: 'live-pattern-block',
      toolName: 'gmail.sendEmail',
      args: { subject: 'Drive', bodyTemplate: 'Hi', recipients: blockedRecipients },
      toolMode: 'live',
      liveSendAllowedPattern: 'myname+*@gmail.com',
      liveAllowlistLoader
    });
    expect(patternBlockRes.ok).toBe(false);
    expect(patternBlockRes.error.code).toBe('RECIPIENT_NOT_ALLOWED');
    expect(patternBlockRes.error.message).toContain('LIVE_SEND_ALLOWED_PATTERN');

    // Case 2: myname+notinsheet@gmail.com matches pattern, but is NOT in Google sheet allowlist
    const notInSheet = [
      { rollNo: '22CSE888', name: 'Missing', email: 'myname+notinsheet@gmail.com' }
    ];
    const hash2 = computeApprovalPayloadHash({
      runId: run._id,
      stepId: 'live-sheet-block',
      toolName: 'gmail.sendEmail',
      subject: 'Drive',
      bodyTemplate: 'Hi',
      recipients: notInSheet
    });
    await Approval.create({
      runId: run._id,
      stepId: 'live-sheet-block',
      toolName: 'gmail.sendEmail',
      status: 'approved',
      originalPayload: { subject: 'Drive', bodyTemplate: 'Hi', recipients: notInSheet },
      originalPayloadHash: hash2,
      approvedPayloadHash: hash2
    });

    const sheetBlockRes = await executeTool({
      runId: run._id,
      stepId: 'live-sheet-block',
      toolName: 'gmail.sendEmail',
      args: { subject: 'Drive', bodyTemplate: 'Hi', recipients: notInSheet },
      toolMode: 'live',
      liveSendAllowedPattern: 'myname+*@gmail.com',
      liveAllowlistLoader
    });
    expect(sheetBlockRes.ok).toBe(false);
    expect(sheetBlockRes.error.code).toBe('RECIPIENT_NOT_ALLOWED');
    expect(liveAllowlistLoader).toHaveBeenCalledTimes(1);

    // Verify allowlist_lookup AuditEvent exists with count only (no raw emails)
    const allowlistAudit = await AuditEvent.findOne({ runId: run._id, event: 'allowlist_lookup' }).lean();
    expect(allowlistAudit).not.toBeNull();
    expect(allowlistAudit.maskedResult.allowedCount).toBe(2);
    expect(JSON.stringify(allowlistAudit)).not.toContain('myname+22cse001@gmail.com');
  });

  it('records partial send in ToolExecution/AuditEvent and never resends to already-sent recipients on retry', async () => {
    const run = await Run.create({ circularId: sampleCircular._id, status: 'executing', mode: 'live' });
    const r1 = { rollNo: '22CSE001', name: 'Aarav', email: 'myname+22cse001@gmail.com' };
    const r2 = { rollNo: '22IT002', name: 'Ananya', email: 'myname+22it002@gmail.com' };
    const recipients = [r1, r2];

    const liveAllowlistLoader = vi.fn().mockResolvedValue([r1.email, r2.email]);

    const sendMock = vi
      .fn()
      .mockResolvedValueOnce({ data: { id: 'gmail-id-1' } }) // r1 succeeds
      .mockRejectedValueOnce(Object.assign(new Error('Invalid recipient mailbox'), { status: 400 })) // r2 fails on step 1
      .mockResolvedValueOnce({ data: { id: 'gmail-id-2' } }); // r2 succeeds on retry step 2

    const origLiveSend = toolRegistry['gmail.sendEmail'].liveHandler;
    toolRegistry['gmail.sendEmail'].liveHandler = async (args, ctx) =>
      liveGmail.sendEmail(args, {
        ...ctx,
        authClient: {},
        sendDelayMs: 0,
        gmailApi: { users: { messages: { send: sendMock } } }
      });

    try {
      const hash1 = computeApprovalPayloadHash({
        runId: run._id,
        stepId: 'step-partial-1',
        toolName: 'gmail.sendEmail',
        subject: 'Drive Invite',
        bodyTemplate: 'Hi {{name}}',
        recipients
      });
      await Approval.create({
        runId: run._id,
        stepId: 'step-partial-1',
        toolName: 'gmail.sendEmail',
        status: 'approved',
        originalPayload: { subject: 'Drive Invite', bodyTemplate: 'Hi {{name}}', recipients },
        originalPayloadHash: hash1,
        approvedPayloadHash: hash1
      });

      const firstAttempt = await executeTool({
        runId: run._id,
        stepId: 'step-partial-1',
        toolName: 'gmail.sendEmail',
        args: { subject: 'Drive Invite', bodyTemplate: 'Hi {{name}}', recipients },
        toolMode: 'live',
        liveSendAllowedPattern: 'myname+*@gmail.com',
        liveAllowlistLoader
      });

      expect(firstAttempt.ok).toBe(false);
      expect(firstAttempt.error.code).toBe('PARTIAL_SEND');
      expect(firstAttempt.data.sentCount).toBe(1);
      expect(firstAttempt.data.sent).toHaveLength(1);
      expect(firstAttempt.data.failed).toHaveLength(1);
      expect(firstAttempt.data.failed[0].errorCode).toBe('EXTERNAL_API_ERROR');

      const partialExec = await ToolExecution.findOne({
        runId: run._id,
        stepId: 'step-partial-1'
      }).lean();
      expect(partialExec.status).toBe('partial');
      expect(partialExec.sentRawEmails).toEqual([r1.email]);

      const partialAudit = await AuditEvent.findOne({
        runId: run._id,
        event: 'tool_call_partial'
      }).lean();
      expect(partialAudit).not.toBeNull();
      expect(partialAudit.status).toBe('partial');

      // Retry with a fresh approval on step-partial-2 containing BOTH recipients:
      // must ONLY send to r2 (never resend to r1)
      const hash2 = computeApprovalPayloadHash({
        runId: run._id,
        stepId: 'step-partial-2',
        toolName: 'gmail.sendEmail',
        subject: 'Drive Invite',
        bodyTemplate: 'Hi {{name}}',
        recipients
      });
      await Approval.create({
        runId: run._id,
        stepId: 'step-partial-2',
        toolName: 'gmail.sendEmail',
        status: 'approved',
        originalPayload: { subject: 'Drive Invite', bodyTemplate: 'Hi {{name}}', recipients },
        originalPayloadHash: hash2,
        approvedPayloadHash: hash2
      });

      const retryAttempt = await executeTool({
        runId: run._id,
        stepId: 'step-partial-2',
        toolName: 'gmail.sendEmail',
        args: { subject: 'Drive Invite', bodyTemplate: 'Hi {{name}}', recipients },
        toolMode: 'live',
        liveSendAllowedPattern: 'myname+*@gmail.com',
        liveAllowlistLoader
      });

      expect(retryAttempt.ok).toBe(true);
      expect(retryAttempt.data.sentCount).toBe(1);
      // Total Gmail API send calls across both attempts: 2 (r1 once, r2 failed once, r2 succeeded once = 3 calls; r1 never resent)
      expect(sendMock).toHaveBeenCalledTimes(3);
      expect(retryAttempt.data.recipientEmails).toEqual([r2.email]);
    } finally {
      toolRegistry['gmail.sendEmail'].liveHandler = origLiveSend;
    }
  });

  it('sends live Telegram only to configured chat ID via fetch and respects TELEGRAM_MODE=mock', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, result: { message_id: 777 } })
    });

    const liveRes = await liveTelegram.notifyCoordinator(
      { message: 'Coordinator check', severity: 'info' },
      {
        botToken: '123456:FAKE_TOKEN_VALUE',
        coordinatorChatId: '987654321',
        fetchImpl: fetchMock
      }
    );

    expect(liveRes.deliveredTo).toBe('987654321');
    expect(liveRes.messageId).toBe('777');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe('https://api.telegram.org/bot123456:FAKE_TOKEN_VALUE/sendMessage');
    expect(JSON.parse(calledInit.body).chat_id).toBe('987654321');

    // When TOOL_MODE=live and TELEGRAM_MODE=mock, gateway routes telegram.notifyCoordinator to MockOutbox
    const run = await Run.create({ circularId: sampleCircular._id, status: 'executing', mode: 'live' });
    const mockRes = await executeTool({
      runId: run._id,
      stepId: 'tg-mock-while-live',
      toolName: 'telegram.notifyCoordinator',
      args: { message: 'Should go to mock outbox' },
      toolMode: 'live',
      telegramMode: 'mock'
    });
    expect(mockRes.ok).toBe(true);
    const outbox = await MockOutbox.find({ runId: run._id, tool: 'telegram.notifyCoordinator' }).lean();
    expect(outbox).toHaveLength(1);
  });

  it('stops live gmail.sendEmail immediately on AbortSignal without sending remaining recipients', async () => {
    const controller = new AbortController();
    const sendMock = vi.fn().mockImplementation(async () => {
      controller.abort(new Error('Timed out'));
      return { data: { id: 'sent-1' } };
    });

    const recipients = [
      { rollNo: '22CSE001', name: 'Aarav', email: 'myname+22cse001@gmail.com' },
      { rollNo: '22IT002', name: 'Ananya', email: 'myname+22it002@gmail.com' }
    ];

    const res = await liveGmail.sendEmail(
      { subject: 'Drive', bodyTemplate: 'Hi', recipients },
      {
        signal: controller.signal,
        authClient: {},
        sendDelayMs: 0,
        gmailApi: { users: { messages: { send: sendMock } } }
      }
    );

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(res.partial).toBe(true);
    expect(res.sentCount).toBe(1);
    expect(res.failed).toHaveLength(1);
    expect(res.failed[0].errorCode).toBe('TIMEOUT');
  });

  it('handles GET /oauth2callback via standalone OAuth handler, writes token file, and guards /oauth2callback in Express app', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-oauth-'));
    const tokenPath = path.join(tmpDir, 'google-token.json');
    const logs = [];
    let completionCode = null;

    const fakeOAuthClient = {
      getToken: vi.fn().mockResolvedValue({
        tokens: {
          access_token: 'mock-access-token',
          refresh_token: 'mock-refresh-token',
          expiry_date: Date.now() + 3600000
        }
      })
    };

    const handler = createOAuthCallbackHandler({
      redirectUri: 'http://localhost:4000/oauth2callback',
      expectedState: 'state-xyz',
      oauth2Client: fakeOAuthClient,
      tokenPath,
      log: (msg) => logs.push(msg),
      logError: (msg) => logs.push(msg),
      onComplete: (code) => {
        completionCode = code;
      }
    });

    const oauthServer = http.createServer(handler);
    await new Promise((resolve) => oauthServer.listen(0, '127.0.0.1', resolve));
    const { port } = oauthServer.address();

    try {
      // Unknown path returns 404 mentioning expected callback path
      const badRes = await fetch(`http://127.0.0.1:${port}/wrong-path`);
      expect(badRes.status).toBe(404);
      expect(await badRes.text()).toContain('/oauth2callback');

      // Valid callback saves token file without printing token and returns exact browser text
      const okRes = await fetch(`http://127.0.0.1:${port}/oauth2callback?code=test-code&state=state-xyz`);
      expect(okRes.status).toBe(200);
      expect(await okRes.text()).toBe('PlacementPilot authorization saved. You can close this tab.');
      expect(completionCode).toBe(0);
      expect(fakeOAuthClient.getToken).toHaveBeenCalledWith('test-code');

      expect(fs.existsSync(tokenPath)).toBe(true);
      const saved = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
      expect(saved.refresh_token).toBe('mock-refresh-token');
      expect(logs).toContain('Google authorization saved');
      expect(logs.join('\n')).not.toContain('mock-refresh-token');
      expect(logs.join('\n')).not.toContain('test-code');
    } finally {
      await new Promise((resolve) => oauthServer.close(resolve));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Main Express dev app guards /oauth2callback with clear instructions
    const expressApp = createApp();
    const appServer = await new Promise((resolve) => {
      const s = expressApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const appPort = appServer.address().port;

    try {
      const devGuardRes = await fetch(`http://127.0.0.1:${appPort}/oauth2callback`);
      expect(devGuardRes.status).toBe(409);
      expect(await devGuardRes.text()).toBe('Stop the dev server and run npm run google:auth');
    } finally {
      await new Promise((resolve) => appServer.close(resolve));
    }
  });

  it('parses configurable GOOGLE_REDIRECT_URI ports, binds localhost dual-stack, and formats bind errors', async () => {
    const parsed = parseRedirectUri('http://localhost:4100/oauth2callback');
    expect(parsed).toEqual({
      origin: 'http://localhost:4100',
      hostname: 'localhost',
      port: 4100,
      callbackPath: '/oauth2callback'
    });

    expect(formatBindError({ code: 'EADDRINUSE' }, 4000)).toBe(
      'Port 4000 is already in use. Stop the dev server first.'
    );
    expect(formatBindError({ code: 'EACCES' }, 4000)).toContain(
      'netsh interface ipv4 show excludedportrange protocol=tcp'
    );
    expect(formatBindError({ code: 'EPERM', message: 'Permission denied' }, 4100)).toBe(
      'EPERM: Permission denied'
    );

    // Real bind attempt on localhost (ephemeral port 0) accepts IPv4 and detects EADDRINUSE on second bind
    const s1 = http.createServer((_req, res) => res.end('ok'));
    await startOAuthServer(s1, { port: 0, hostname: 'localhost' });
    const boundPort = s1.address().port;

    try {
      const ipv4Res = await fetch(`http://127.0.0.1:${boundPort}/`);
      expect(ipv4Res.status).toBe(200);

      // Verify IPv6 ::1 also reaches the same dual-stack server
      const ipv6Res = await fetch(`http://[::1]:${boundPort}/`);
      expect(ipv6Res.status).toBe(200);

      const s2 = http.createServer();
      await expect(startOAuthServer(s2, { port: boundPort, hostname: 'localhost' })).rejects.toThrow(
        `Port ${boundPort} is already in use. Stop the dev server first.`
      );
    } finally {
      await new Promise((resolve) => s1.close(resolve));
    }
  });

  it('check:send picks the first matching master sheet student, masks output, and supports --expect-block', async () => {
    const run = await Run.create({ circularId: sampleCircular._id, status: 'executing', mode: 'live' });
    const masterStudents = [
      { rollNo: '22ECE001', name: 'Other', email: 'other@external.example.com' },
      { rollNo: '22CSE001', name: 'Aarav', email: 'myname+22cse001@gmail.com' },
      { rollNo: '22IT002', name: 'Ananya', email: 'myname+22it002@gmail.com' }
    ];

    const sendMock = vi.fn().mockResolvedValue({ data: { id: 'gmail-check-1' } });
    const origLiveSend = toolRegistry['gmail.sendEmail'].liveHandler;
    toolRegistry['gmail.sendEmail'].liveHandler = async (args, ctx) =>
      liveGmail.sendEmail(args, {
        ...ctx,
        authClient: {},
        sendDelayMs: 0,
        gmailApi: { users: { messages: { send: sendMock } } }
      });

    try {
      const logs = [];
      const okSummary = await runSendCheck({
        runId: run._id,
        stepId: 'check-send-ok',
        expectBlock: false,
        liveSendAllowedPattern: 'myname+*@gmail.com',
        readMasterStudents: async () => ({ students: masterStudents }),
        executeToolFn: (params) =>
          executeTool({
            ...params,
            liveAllowlistLoader: async () => masterStudents.map((s) => s.email)
          }),
        log: (m) => logs.push(m)
      });

      expect(okSummary).toEqual({
        recipient: 'm***@gmail.com',
        code: 'OK',
        sentCount: 1
      });
      expect(logs[0]).not.toContain('myname+22cse001@gmail.com');
      expect(sendMock).toHaveBeenCalledTimes(1);

      // --expect-block verifies RECIPIENT_NOT_ALLOWED against a non-allowlisted address
      const blockLogs = [];
      const blockSummary = await runSendCheck({
        runId: run._id,
        stepId: 'check-send-block',
        expectBlock: true,
        liveSendAllowedPattern: 'myname+*@gmail.com',
        readMasterStudents: async () => ({ students: masterStudents }),
        executeToolFn: (params) =>
          executeTool({
            ...params,
            liveAllowlistLoader: async () => masterStudents.map((s) => s.email)
          }),
        log: (m) => blockLogs.push(m)
      });

      expect(blockSummary).toEqual({
        recipient: 'b***@not-allowlisted.example.com',
        code: 'RECIPIENT_NOT_ALLOWED',
        sentCount: 0
      });
      expect(blockLogs[0]).not.toContain('blocked-demo@not-allowlisted.example.com');
    } finally {
      toolRegistry['gmail.sendEmail'].liveHandler = origLiveSend;
    }
  });

  it('maps Google auth failures (401 / invalid_grant) to AUTH_FAILED on external_send allowlist and handler paths', async () => {
    const run = await Run.create({ circularId: sampleCircular._id, status: 'executing', mode: 'live' });
    const recipients = [{ rollNo: '22CSE001', name: 'Aarav', email: 'myname+22cse001@gmail.com' }];

    const hash1 = computeApprovalPayloadHash({
      runId: run._id,
      stepId: 'ext-auth-allowlist',
      toolName: 'gmail.sendEmail',
      subject: 'Drive',
      bodyTemplate: 'Hi',
      recipients
    });
    await Approval.create({
      runId: run._id,
      stepId: 'ext-auth-allowlist',
      toolName: 'gmail.sendEmail',
      status: 'approved',
      originalPayload: { subject: 'Drive', bodyTemplate: 'Hi', recipients },
      originalPayloadHash: hash1,
      approvedPayloadHash: hash1
    });

    // Case 1: invalid_grant during live allowlist lookup returns AUTH_FAILED (not EXECUTION_FAILED)
    const allowlistAuthRes = await executeTool({
      runId: run._id,
      stepId: 'ext-auth-allowlist',
      toolName: 'gmail.sendEmail',
      args: { subject: 'Drive', bodyTemplate: 'Hi', recipients },
      toolMode: 'live',
      liveSendAllowedPattern: 'myname+*@gmail.com',
      liveAllowlistLoader: async () => {
        const err = new Error('invalid_grant: Token has been expired or revoked.');
        err.response = { data: { error: 'invalid_grant' } };
        throw err;
      }
    });
    expect(allowlistAuthRes.ok).toBe(false);
    expect(allowlistAuthRes.error.code).toBe('AUTH_FAILED');

    // Case 2: raw 401/invalid_grant inside gmail.sendEmail handler also returns AUTH_FAILED
    const hash2 = computeApprovalPayloadHash({
      runId: run._id,
      stepId: 'ext-auth-handler',
      toolName: 'gmail.sendEmail',
      subject: 'Drive',
      bodyTemplate: 'Hi',
      recipients
    });
    await Approval.create({
      runId: run._id,
      stepId: 'ext-auth-handler',
      toolName: 'gmail.sendEmail',
      status: 'approved',
      originalPayload: { subject: 'Drive', bodyTemplate: 'Hi', recipients },
      originalPayloadHash: hash2,
      approvedPayloadHash: hash2
    });

    const origLiveSend = toolRegistry['gmail.sendEmail'].liveHandler;
    toolRegistry['gmail.sendEmail'].liveHandler = async () => {
      const err = new Error('invalid_grant');
      err.status = 401;
      throw err;
    };
    try {
      const handlerAuthRes = await executeTool({
        runId: run._id,
        stepId: 'ext-auth-handler',
        toolName: 'gmail.sendEmail',
        args: { subject: 'Drive', bodyTemplate: 'Hi', recipients },
        toolMode: 'live',
        liveSendAllowedPattern: 'myname+*@gmail.com',
        liveAllowlistLoader: async () => ['myname+22cse001@gmail.com']
      });
      expect(handlerAuthRes.ok).toBe(false);
      expect(handlerAuthRes.error.code).toBe('AUTH_FAILED');
    } finally {
      toolRegistry['gmail.sendEmail'].liveHandler = origLiveSend;
    }
  });

  it('preserves identifier fields in maskPii while masking phones in free text and contact fields', () => {
    const sample = {
      runId: '6b1a8bebf47ec4bde6ad806f',
      stepId: '1796901868180',
      toolName: 'gmail.sendEmail',
      gmailMessageId: '193847291055',
      approvalId: '98765432101234',
      event: 'tool_call_succeeded',
      phone: '+91-9876543210',
      notes: 'Call coordinator at 9876543210 or email test@example.com'
    };

    const masked = maskPii(sample);
    expect(masked.runId).toBe('6b1a8bebf47ec4bde6ad806f');
    expect(masked.stepId).toBe('1796901868180');
    expect(masked.toolName).toBe('gmail.sendEmail');
    expect(masked.gmailMessageId).toBe('193847291055');
    expect(masked.approvalId).toBe('98765432101234');
    expect(masked.event).toBe('tool_call_succeeded');
    expect(masked.phone).toBe('******3210');
    expect(masked.notes).not.toContain('9876543210');
    expect(masked.notes).not.toContain('test@example.com');
  });

  it('ignores placeholder GOOGLE_REFRESH_TOKEN, logs a warning, and uses token file instead', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-token-'));
    const tokenPath = path.join(tmpDir, 'google-token.json');
    fs.writeFileSync(
      tokenPath,
      JSON.stringify({ access_token: 'acc-1', refresh_token: 'real-file-refresh-token' })
    );

    const warnings = [];
    try {
      const client = getAuthorizedGoogleClient({
        tokenPath,
        envRefreshToken: 'your_google_refresh_token',
        clientId: 'client-id',
        clientSecret: 'client-secret',
        redirectUri: 'http://localhost:4000/oauth2callback',
        log: { warn: (msg) => warnings.push(msg) }
      });

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('Ignoring placeholder GOOGLE_REFRESH_TOKEN');
      expect(client.credentials.refresh_token).toBe('real-file-refresh-token');

      // When token file has no refresh_token and env is a placeholder, throws AUTH_FAILED
      const emptyTokenPath = path.join(tmpDir, 'missing-token.json');
      expect(() =>
        getAuthorizedGoogleClient({
          tokenPath: emptyTokenPath,
          envRefreshToken: 'your_google_refresh_token',
          clientId: 'client-id',
          clientSecret: 'client-secret',
          redirectUri: 'http://localhost:4000/oauth2callback',
          log: { warn: (msg) => warnings.push(msg) }
        })
      ).toThrow(/Google OAuth token not found/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
