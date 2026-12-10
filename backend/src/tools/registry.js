import { z } from 'zod';
import * as mockGmail from './mocks/gmail.js';
import * as mockSheets from './mocks/sheets.js';
import * as mockCalendar from './mocks/calendar.js';
import * as mockTelegram from './mocks/telegram.js';

const recipientSchema = z
  .object({
    rollNo: z.string().trim().min(1),
    name: z.string().trim().min(1),
    email: z.string().trim().email()
  })
  .strict();

const trackerRowSchema = z
  .object({
    rollNo: z.string().min(1),
    name: z.string().min(1),
    branch: z.string().min(1),
    cgpa: z.number().min(0).max(10),
    status: z.string().min(1)
  })
  .strict();

/**
 * Central Tool Registry.
 * Every tool schema uses .strict() to reject unknown/injected parameters.
 * Live handlers will be plugged in during Phase 3; until then TOOL_MODE=live
 * fails explicitly with NOT_IMPLEMENTED (no silent fallback to mock).
 */
export const toolRegistry = {
  'gmail.listNewCirculars': {
    name: 'gmail.listNewCirculars',
    description: 'List pending/unread placement circular messages from Gmail.',
    riskLevel: 'read',
    inputSchema: z
      .object({
        limit: z.number().int().min(1).max(50).optional().default(10)
      })
      .strict(),
    mockHandler: mockGmail.listNewCirculars,
    liveHandler: null
  },

  'gmail.getMessage': {
    name: 'gmail.getMessage',
    description: 'Fetch a single circular email body and PDF text by gmailMessageId.',
    riskLevel: 'read',
    inputSchema: z
      .object({
        gmailMessageId: z.string().min(1)
      })
      .strict(),
    mockHandler: mockGmail.getMessage,
    liveHandler: null
  },

  'sheets.readStudents': {
    name: 'sheets.readStudents',
    description: 'Read student master records from the Student store / Google Sheet.',
    riskLevel: 'read',
    inputSchema: z
      .object({
        batch: z.number().int().min(2000).max(2100).optional()
      })
      .strict(),
    mockHandler: mockSheets.readStudents,
    liveHandler: null
  },

  'sheets.createTrackerTab': {
    name: 'sheets.createTrackerTab',
    description: 'Create a company tracker tab in Google Sheets.',
    riskLevel: 'internal_write',
    inputSchema: z
      .object({
        tabName: z.string().min(1),
        companyName: z.string().min(1),
        role: z.string().min(1)
      })
      .strict(),
    mockHandler: mockSheets.createTrackerTab,
    liveHandler: null
  },

  'sheets.appendTrackerRows': {
    name: 'sheets.appendTrackerRows',
    description: 'Append eligible student rows to a tracker tab in Google Sheets.',
    riskLevel: 'internal_write',
    inputSchema: z
      .object({
        tabName: z.string().min(1),
        rows: z.array(trackerRowSchema).min(1)
      })
      .strict(),
    mockHandler: mockSheets.appendTrackerRows,
    liveHandler: null
  },

  'calendar.createEvent': {
    name: 'calendar.createEvent',
    description: 'Create a placement deadline or test event in Google Calendar.',
    riskLevel: 'internal_write',
    inputSchema: z
      .object({
        title: z.string().min(1),
        startIso: z.string().min(1),
        endIso: z.string().min(1),
        description: z.string().optional().default('')
      })
      .strict(),
    mockHandler: mockCalendar.createEvent,
    liveHandler: null
  },

  'telegram.notifyCoordinator': {
    name: 'telegram.notifyCoordinator',
    description: 'Send a status or approval notification strictly to the authorized coordinator.',
    riskLevel: 'internal_write',
    inputSchema: z
      .object({
        message: z.string().min(1).max(4000),
        severity: z.enum(['info', 'warning', 'action_required']).optional().default('info'),
        approvalId: z.string().optional()
      })
      .strict(),
    mockHandler: mockTelegram.notifyCoordinator,
    liveHandler: null
  },

  'gmail.sendEmail': {
    name: 'gmail.sendEmail',
    description: 'Send placement emails to approved eligible students.',
    riskLevel: 'external_send',
    inputSchema: z
      .object({
        subject: z.string().min(1),
        bodyTemplate: z.string().min(1),
        recipients: z.array(recipientSchema).min(1)
      })
      .strict(),
    mockHandler: mockGmail.sendEmail,
    liveHandler: null
  }
};

export function getToolDefinition(toolName) {
  return Object.prototype.hasOwnProperty.call(toolRegistry, toolName)
    ? toolRegistry[toolName]
    : null;
}
