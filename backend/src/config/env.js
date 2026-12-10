import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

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
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

    MONGODB_URI: z.string().optional().default(''),
    MONGODB_DB_NAME: z.string().min(1).default('placementpilot'),
    MONGODB_TEST_URI: z.string().optional().default(''),

    GEMINI_API_KEY: z.string().optional().default(''),
    GEMINI_MODEL: z.string().min(1).default('gemini-2.5-flash'),

    MAX_RECIPIENTS: z.coerce.number().int().min(1).max(1000).default(100),
    MAX_STEPS_PER_RUN: z.coerce.number().int().min(1).max(100).default(15),
    MAX_LLM_CALLS_PER_RUN: z.coerce.number().int().min(1).max(50).default(10),
    RUN_LOCK_TTL_MS: z.coerce.number().int().min(5000).max(900000).default(120000),

    SEED_EMAIL_BASE: z.string().email().default('placement.test@example.com'),

    GOOGLE_CLIENT_ID: z.string().optional().default(''),
    GOOGLE_CLIENT_SECRET: z.string().optional().default(''),
    GOOGLE_REDIRECT_URI: z.string().optional().default('http://localhost:4000/oauth2callback'),
    GOOGLE_REFRESH_TOKEN: z.string().optional().default(''),
    GOOGLE_MASTER_SHEET_ID: z.string().optional().default(''),
    GOOGLE_MASTER_SHEET_RANGE: z.string().optional().default('Students!A1:K'),
    GOOGLE_CALENDAR_ID: z.string().optional().default('primary'),
    GMAIL_POLL_QUERY: z
      .string()
      .optional()
      .default('is:unread subject:(placement OR recruitment OR hiring OR drive)'),

    TELEGRAM_BOT_TOKEN: z.string().optional().default(''),
    TELEGRAM_COORDINATOR_CHAT_ID: z.string().optional().default(''),

    GMAIL_POLL_CRON: z.string().min(1).default('*/2 * * * *')
  })
  .superRefine((val, ctx) => {
    // Live mode requires explicit credentials for external integrations and MongoDB Atlas.
    if (val.TOOL_MODE === 'live' && val.NODE_ENV !== 'test') {
      const requiredLiveKeys = [
        'MONGODB_URI',
        'GEMINI_API_KEY',
        'GOOGLE_CLIENT_ID',
        'GOOGLE_CLIENT_SECRET',
        'GOOGLE_REFRESH_TOKEN',
        'GOOGLE_MASTER_SHEET_ID',
        'TELEGRAM_BOT_TOKEN',
        'TELEGRAM_COORDINATOR_CHAT_ID'
      ];
      for (const key of requiredLiveKeys) {
        if (!val[key] || val[key].trim() === '') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} is required when TOOL_MODE=live`
          });
        }
      }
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
