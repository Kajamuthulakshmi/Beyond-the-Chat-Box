import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { env } from '../config/env.js';
import {
  AUTH_COOKIE_NAME,
  getAuthCookieOptions,
  getClearCookieOptions,
  requireAuth
} from '../middleware/auth.js';
import { toSafeUser, User } from '../models/index.js';
import { recordAuditEvent } from '../services/audit.js';
import { maskPiiString } from '../services/piiMasker.js';

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1)
});

export function createLoginRateLimiter() {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { keyGeneratorIpFallback: false },
    keyGenerator: (req) => {
      const ip = req.ip || req.socket?.remoteAddress || 'unknown';
      const email = String(req.body?.email || '').trim().toLowerCase();
      return `${ip}:${email}`;
    },
    handler: (_req, res) => {
      res.status(429).json({
        ok: false,
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many failed login attempts. Please try again in 15 minutes.'
        }
      });
    }
  });
}

export function createAuthRouter({ rateLimiter = null } = {}) {
  const router = Router();
  const limiter = rateLimiter || createLoginRateLimiter();

  router.post('/login', limiter, async (req, res) => {
    try {
      const rawEmail = String(req.body?.email || '').trim().toLowerCase();
      const parsed = loginSchema.safeParse({
        email: rawEmail,
        password: req.body?.password
      });

      if (!parsed.success) {
        await recordAuditEvent({
          runId: null,
          stepId: 'auth-login',
          event: 'login_failed',
          phase: 'auth',
          toolName: 'auth.login',
          status: 'blocked',
          actor: 'auth',
          actorId: 'anonymous',
          args: rawEmail ? { email: maskPiiString(rawEmail) } : null,
          rationale: 'Login failed due to missing or malformed credentials.'
        });
        return res.status(401).json({
          ok: false,
          error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' }
        });
      }

      const { email, password } = parsed.data;
      const user = await User.findOne({ email });
      const passwordValid =
        Boolean(user && user.isActive) && (await bcrypt.compare(password, user.passwordHash));

      if (!passwordValid) {
        await recordAuditEvent({
          runId: null,
          stepId: 'auth-login',
          event: 'login_failed',
          phase: 'auth',
          toolName: 'auth.login',
          status: 'blocked',
          actor: 'auth',
          actorId: user?._id ? String(user._id) : 'anonymous',
          actorRole: user?.role || '',
          args: { email: maskPiiString(email) },
          rationale: 'Failed login attempt (invalid credentials or inactive user).'
        });
        return res.status(401).json({
          ok: false,
          error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' }
        });
      }

      user.lastLoginAt = new Date();
      await user.save();

      const token = jwt.sign(
        { sub: String(user._id), role: user.role },
        env.JWT_SECRET,
        { expiresIn: '8h' }
      );

      res.cookie(AUTH_COOKIE_NAME, token, getAuthCookieOptions());

      await recordAuditEvent({
        runId: null,
        stepId: 'auth-login',
        event: 'login_succeeded',
        phase: 'auth',
        toolName: 'auth.login',
        status: 'succeeded',
        actor: `user:${user._id}`,
        actorId: String(user._id),
        actorRole: user.role,
        rationale: `Authenticated ${user.role} session via cookie JWT.`
      });

      return res.json({
        ok: true,
        user: toSafeUser(user)
      });
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: { code: 'INTERNAL_ERROR', message: err.message }
      });
    }
  });

  router.post('/logout', requireAuth, async (req, res) => {
    try {
      await recordAuditEvent({
        runId: null,
        stepId: 'auth-logout',
        event: 'logout',
        phase: 'auth',
        toolName: 'auth.logout',
        status: 'info',
        actor: `user:${req.user.id}`,
        actorId: req.user.id,
        actorRole: req.user.role,
        rationale: 'User signed out and session cookie cleared.'
      });

      res.clearCookie(AUTH_COOKIE_NAME, getClearCookieOptions());
      return res.json({ ok: true });
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: { code: 'INTERNAL_ERROR', message: err.message }
      });
    }
  });

  router.get('/me', requireAuth, (req, res) => {
    return res.json({
      ok: true,
      user: {
        id: req.user.id,
        name: req.user.name,
        email: req.user.email,
        role: req.user.role
      }
    });
  });

  return router;
}
