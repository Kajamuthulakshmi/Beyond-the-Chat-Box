import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';
import { buildDefaultLiveAllowedPattern } from '../services/allowlistPattern.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendEnvPath = path.resolve(__dirname, '../../.env');
const rootEnvPath = path.resolve(__dirname, '../../../.env');

// Load backend/.env first, then root .env as fallback; skip during tests so tests remain isolated.
if (process.env.NODE_ENV !== 'test') {
  dotenv.config({ path: backendEnvPath });
  dotenv.config({ path: rootEnvPath });
}

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    TOOL_MODE: z.enum(['mock', 'live']).default('mock'),
    TELEGRAM_MODE: z.enum(['mock', 'live']).default('mock'),
    LLM_MODE: z.enum(['mock', 'live']).default('mock'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

    MONGODB_URI: z.string().optional().default(''),
    MONGODB_DB_NAME: z.string().min(1).default('placementpilot'),
    MONGODB_TEST_URI: z.string().optional().default(''),

    GEMINI_API_KEY: z.string().optional().default(''),
    GEMINI_MODEL: z.string().min(1).default('gemini-2.5-flash'),
    LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(45000),

    MAX_RECIPIENTS: z.coerce.number().int().min(1).max(1000).default(100),
    MAX_STEPS_PER_RUN: z.coerce.number().int().min(1).max(100).default(15),
    MAX_LLM_CALLS_PER_RUN: z.coerce.number().int().min(1).max(50).default(10),
    RUN_LOCK_TTL_MS: z.coerce.number().int().min(5000).max(900000).default(120000),

    SEED_EMAIL_BASE: z.string().email().default('placement.test@example.com'),
    LIVE_SEND_ALLOWED_PATTERN: z.string().optional().default(''),

    GOOGLE_CLIENT_ID: z.string().optional().default(''),
    GOOGLE_CLIENT_SECRET: z.string().optional().default(''),
    GOOGLE_REDIRECT_URI: z.string().optional().default('http://localhost:4000/oauth2callback'),
    GOOGLE_REFRESH_TOKEN: z.string().optional().default(''),
    GOOGLE_MASTER_SHEET_ID: z.string().optional().default(''),
    GOOGLE_MASTER_SHEET_RANGE: z.string().optional().default('Students!A1:Z'),
    GOOGLE_CALENDAR_ID: z.string().optional().default('primary'),
    GMAIL_POLL_QUERY: z
      .string()
      .optional()
      .default('is:unread subject:(placement OR recruitment OR hiring OR drive)'),

    TELEGRAM_BOT_TOKEN: z.string().optional().default(''),
    TELEGRAM_COORDINATOR_CHAT_ID: z.string().optional().default(''),

    APPROVAL_TTL_MS: z.coerce.number().int().min(60000).max(604800000).default(172800000),
    ALLOWED_CIRCULAR_SENDERS: z.string().optional().default(''),
    ALLOWED_CIRCULAR_SUBJECT_KEYWORDS: z
      .string()
      .optional()
      .default('placement,recruitment,hiring,drive,campus,internship'),
    REMINDER_HOURS_BEFORE_DEADLINE: z.coerce.number().min(1).max(168).default(24),
    SCHEDULER_ENABLED: z
      .preprocess((v) => v === true || v === 'true' || v === '1', z.boolean())
      .default(false),
    BACKGROUND_POLLING_ENABLED: z
      .preprocess((v) => v === true || v === 'true' || v === '1', z.boolean())
      .default(false),
    TELEGRAM_POLLING_ENABLED: z
      .preprocess((v) => v === true || v === 'true' || v === '1', z.boolean())
      .default(false),

    MANUAL_MINUTES_PER_CIRCULAR: z.coerce.number().min(1).max(240).default(25),
    FRONTEND_ORIGIN: z.string().min(1).default('http://localhost:5173'),
    JWT_SECRET: z
      .string({ required_error: 'JWT_SECRET is required and must be at least 32 characters' })
      .trim()
      .min(32, 'JWT_SECRET must be at least 32 characters'),

    GMAIL_POLL_CRON: z.string().min(1).default('*/2 * * * *')
  })
  .transform((val) => ({
    ...val,
    LIVE_SEND_ALLOWED_PATTERN:
      val.LIVE_SEND_ALLOWED_PATTERN && val.LIVE_SEND_ALLOWED_PATTERN.trim() !== ''
        ? val.LIVE_SEND_ALLOWED_PATTERN.trim()
        : buildDefaultLiveAllowedPattern(val.SEED_EMAIL_BASE)
  }))
  .superRefine((val, ctx) => {
    // Live Google mode requires MongoDB + Google OAuth client + master sheet ID
    // (OAuth tokens may live in backend/.secrets/google-token.json or GOOGLE_REFRESH_TOKEN).
    if (val.TOOL_MODE === 'live' && val.NODE_ENV !== 'test') {
      const requiredGoogleKeys = [
        'MONGODB_URI',
        'GOOGLE_CLIENT_ID',
        'GOOGLE_CLIENT_SECRET',
        'GOOGLE_MASTER_SHEET_ID'
      ];
      for (const key of requiredGoogleKeys) {
        if (!val[key] || val[key].trim() === '') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} is required when TOOL_MODE=live`
          });
        }
      }
    }

    // Telegram credentials are required ONLY when TELEGRAM_MODE=live.
    if (val.TELEGRAM_MODE === 'live' && val.NODE_ENV !== 'test') {
      if (!val.TELEGRAM_BOT_TOKEN || val.TELEGRAM_BOT_TOKEN.trim() === '') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['TELEGRAM_BOT_TOKEN'],
          message: 'TELEGRAM_BOT_TOKEN is required when TELEGRAM_MODE=live'
        });
      }
      if (!val.TELEGRAM_COORDINATOR_CHAT_ID || val.TELEGRAM_COORDINATOR_CHAT_ID.trim() === '') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['TELEGRAM_COORDINATOR_CHAT_ID'],
          message: 'TELEGRAM_COORDINATOR_CHAT_ID is required when TELEGRAM_MODE=live'
        });
      }
    }

    // Gemini API key is required when LLM_MODE=live (and not a placeholder).
    if (val.LLM_MODE === 'live' && val.NODE_ENV !== 'test') {
      const key = String(val.GEMINI_API_KEY || '').trim();
      if (!key || /^your_/i.test(key) || /<[^>]+>/.test(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['GEMINI_API_KEY'],
          message: 'GEMINI_API_KEY is required when LLM_MODE=live'
        });
      }
    }

    if (
      val.JWT_SECRET &&
      (/^your_/i.test(val.JWT_SECRET) || /<[^>]+>/.test(val.JWT_SECRET))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_SECRET'],
        message: 'JWT_SECRET must be a real secret value, not a placeholder'
      });
    }

    if (
      val.TELEGRAM_COORDINATOR_CHAT_ID &&
      !/^-?\d+$/.test(val.TELEGRAM_COORDINATOR_CHAT_ID.trim())
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TELEGRAM_COORDINATOR_CHAT_ID'],
        message: 'TELEGRAM_COORDINATOR_CHAT_ID must be a numeric Telegram chat ID'
      });
    }
  });

/**
 * Parse and validate environment configuration using Zod.
 * Accepts an optional source object for isolated unit testing.
 */
export function parseEnv(rawEnv = process.env) {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const formatted = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${formatted}`);
  }
  return parsed.data;
}

export const env = parseEnv(process.env);
