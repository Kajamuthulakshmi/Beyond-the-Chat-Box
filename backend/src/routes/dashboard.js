import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { executeCircularRun } from '../agent/loop.js';
import { requireRole } from '../middleware/auth.js';
import { Approval, Circular, Memory, Run } from '../models/index.js';
import { maskPii } from '../safety/pii.js';
import { serializeSafeApproval } from '../services/approvalService.js';
import { getRunAuditTimeline } from '../services/audit.js';
import { toolRegistry } from '../tools/registry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EVIDENCE_DIR = path.resolve(__dirname, '../../../evidence');

function loadLatestEvalSummary() {
  try {
    if (!fs.existsSync(EVIDENCE_DIR)) return null;
    const files = fs
      .readdirSync(EVIDENCE_DIR)
      .filter((f) => f.endsWith('.json') && (f.startsWith('eval-') || f.startsWith('eval-extraction-')))
      .sort()
      .reverse();

    if (files.length === 0) return null;
    // Prefer full `npm run eval` reports over `eval-extraction-*` when present
    const fullEvalFile = files.find((f) => /^eval-\d{4}-/.test(f)) || files[0];
    const raw = JSON.parse(fs.readFileSync(path.join(EVIDENCE_DIR, fullEvalFile), 'utf8'));
    return maskPii({
      file: fullEvalFile,
      mode: raw.mode || 'mock',
      model: raw.model || env.GEMINI_MODEL,
      timestamp: raw.timestamp || null,
      banner: raw.banner || '',
      summary: raw.summary || null
    });
  } catch {
    return null;
  }
}

function sanitizeRunForApi(runDoc, circularDoc = null) {
  const run = runDoc?.toObject ? runDoc.toObject() : runDoc;
  if (!run) return null;

  const safePlan = (run.plan || []).map((step) => ({
    stepIndex: step.stepIndex,
    toolName: step.toolName,
    args: maskPii(step.args || {}),
    rationale: step.rationale,
    status: step.status
  }));

  const circular = circularDoc || (run.circularId && typeof run.circularId === 'object' ? run.circularId : null);

  return {
    _id: String(run._id),
    circularId: circular?._id ? String(circular._id) : String(run.circularId),
    circular: circular
      ? maskPii({
          _id: String(circular._id),
          gmailMessageId: circular.gmailMessageId,
          subject: circular.subject,
          sender: circular.sender,
          status: circular.status,
          sampleCategory: circular.sampleCategory
        })
      : null,
    status: run.status,
    mode: run.mode,
    currentStepIndex: run.currentStepIndex,
    trackerTabName: run.trackerTabName || '',
    pendingApprovalId: run.pendingApprovalId ? String(run.pendingApprovalId) : null,
    reminderJobId: run.reminderJobId || '',
    plan: safePlan,
    extractedRules: run.extractedRules ? maskPii(run.extractedRules) : null,
    eligibilitySummary: run.eligibilitySummary || {
      totalStudents: 0,
      eligibleCount: 0,
      eligibleRollNos: [],
      excludedSummary: {}
    },
    appliedMemoryIds: (run.appliedMemoryIds || []).map(String),
    observations: maskPii(run.observations || []),
    shieldResult: maskPii(run.shieldResult || { suspicious: false, reason: '', regexHits: [] }),
    clarificationReason: maskPii(run.clarificationReason || ''),
    error: maskPii(run.error || ''),
    stepsExecuted: run.stepsExecuted || 0,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt
  };
}

export function createDashboardRouter({ evidenceDirOverride = null } = {}) {
  const router = Router();

  router.get('/overview', async (_req, res) => {
    try {
      const [runs, pendingApprovalsCount, activeMemoriesCount] = await Promise.all([
        Run.find({})
          .select('status eligibilitySummary startedAt completedAt createdAt')
          .lean(),
        Approval.countDocuments({ status: 'pending' }),
        Memory.countDocuments({ active: true })
      ]);

      let completedRuns = 0;
      let awaitingApprovalRuns = 0;
      let needsClarificationRuns = 0;
      let failedRuns = 0;
      let cancelledRuns = 0;
      let activeRuns = 0;
      let studentsReached = 0;

      for (const r of runs) {
        if (r.status === 'completed') {
          completedRuns += 1;
          studentsReached += Number(r.eligibilitySummary?.eligibleCount || 0);
        } else if (r.status === 'awaiting_approval') {
          awaitingApprovalRuns += 1;
        } else if (r.status === 'needs_clarification') {
          needsClarificationRuns += 1;
        } else if (r.status === 'failed') {
          failedRuns += 1;
        } else if (r.status === 'cancelled') {
          cancelledRuns += 1;
        } else {
          activeRuns += 1;
        }
      }

      const manualMinutes = env.MANUAL_MINUTES_PER_CIRCULAR;
      const estimatedMinutesSaved = completedRuns * manualMinutes;
      const latestEval = evidenceDirOverride === false ? null : loadLatestEvalSummary();

      res.json({
        ok: true,
        overview: {
          totalRuns: runs.length,
          completedRuns,
          awaitingApprovalRuns,
          needsClarificationRuns,
          failedRuns,
          cancelledRuns,
          activeRuns,
          pendingApprovalsCount,
          activeMemoriesCount,
          studentsReached,
          manualMinutesPerCircular: manualMinutes,
          estimatedMinutesSaved,
          latestEval
        }
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  router.get('/circulars', async (_req, res) => {
    try {
      const docs = await Circular.find({})
        .sort({ receivedAt: -1, createdAt: -1 })
        .select('gmailMessageId subject sender status isSample sampleCategory receivedAt')
        .lean();
      res.json({
        ok: true,
        circulars: docs.map((c) =>
          maskPii({
            ...c,
            _id: String(c._id)
          })
        )
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  router.get('/runs', async (req, res) => {
    try {
      const statusFilter = req.query.status ? String(req.query.status) : '';
      const query = statusFilter && statusFilter !== 'all' ? { status: statusFilter } : {};
      const docs = await Run.find(query)
        .populate('circularId', 'gmailMessageId subject sender status sampleCategory')
        .sort({ createdAt: -1 })
        .limit(100)
        .lean();

      res.json({
        ok: true,
        runs: docs.map((r) => sanitizeRunForApi(r))
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  router.post('/runs/trigger', requireRole('coordinator'), async (req, res) => {
    try {
      const { circularId } = req.body || {};
      if (!circularId || !mongoose.Types.ObjectId.isValid(String(circularId))) {
        return res.status(400).json({
          ok: false,
          error: { code: 'VALIDATION_FAILED', message: 'Valid circularId is required' }
        });
      }

      const result = await executeCircularRun({
        circularId,
        coordinatorId: req.user?.id || null,
        mode: env.TOOL_MODE,
        llmOptions: { llmMode: env.LLM_MODE }
      });

      return res.json({
        ok: result.ok,
        status: result.status,
        runId: result.run?._id ? String(result.run._id) : null,
        approvalId: result.approval?._id ? String(result.approval._id) : null,
        error: result.error || null
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  router.get('/runs/:id', async (req, res) => {
    try {
      const { id } = req.params;
      if (!mongoose.Types.ObjectId.isValid(String(id))) {
        return res.status(400).json({
          ok: false,
          error: { code: 'VALIDATION_FAILED', message: 'Invalid run id' }
        });
      }

      const run = await Run.findById(id)
        .populate('circularId', 'gmailMessageId subject sender status sampleCategory receivedAt')
        .lean();
      if (!run) {
        return res.status(404).json({
          ok: false,
          error: { code: 'NOT_FOUND', message: 'Run not found' }
        });
      }

      const [auditTimeline, approvals] = await Promise.all([
        getRunAuditTimeline(id),
        Approval.find({ runId: id }).sort({ createdAt: 1 }).lean()
      ]);

      return res.json({
        ok: true,
        run: sanitizeRunForApi(run),
        auditTimeline,
        approvals: approvals.map(serializeSafeApproval)
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  router.get('/runs/:id/export', async (req, res) => {
    try {
      const { id } = req.params;
      if (!mongoose.Types.ObjectId.isValid(String(id))) {
        return res.status(400).json({
          ok: false,
          error: { code: 'VALIDATION_FAILED', message: 'Invalid run id' }
        });
      }

      const run = await Run.findById(id)
        .populate('circularId', 'gmailMessageId subject sender status sampleCategory')
        .lean();
      if (!run) {
        return res.status(404).json({
          ok: false,
          error: { code: 'NOT_FOUND', message: 'Run not found' }
        });
      }

      const auditTimeline = await getRunAuditTimeline(id);
      const exportPayload = maskPii({
        exportedAt: new Date().toISOString(),
        run: sanitizeRunForApi(run),
        auditTimeline
      });

      res.setHeader('Content-Disposition', `attachment; filename="run-${id}-audit.json"`);
      return res.json(exportPayload);
    } catch (err) {
      return res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  router.get('/policies', (_req, res) => {
    const tools = Object.values(toolRegistry).map((t) => ({
      name: t.name,
      riskLevel: t.riskLevel,
      description: t.description,
      argsKeys: Object.keys(t.inputSchema?.shape || {})
    }));

    res.json({
      ok: true,
      policies: {
        riskLevels: {
          read: 'Auto-approved read-only lookup, logged to AuditEvent.',
          internal_write: 'Auto-approved internal workspace/coordinator action, idempotent and audited.',
          external_send:
            'Blocked by gateway unless single-use Approval exists with matching payloadHash, recipient allowlist check passes, and recipient cap is respected.'
        },
        limits: {
          MAX_RECIPIENTS: env.MAX_RECIPIENTS,
          MAX_STEPS_PER_RUN: env.MAX_STEPS_PER_RUN,
          MAX_LLM_CALLS_PER_RUN: env.MAX_LLM_CALLS_PER_RUN,
          LLM_TIMEOUT_MS: env.LLM_TIMEOUT_MS,
          APPROVAL_TTL_MS: env.APPROVAL_TTL_MS,
          RUN_LOCK_TTL_MS: env.RUN_LOCK_TTL_MS,
          MANUAL_MINUTES_PER_CIRCULAR: env.MANUAL_MINUTES_PER_CIRCULAR
        },
        runtimeModes: {
          TOOL_MODE: env.TOOL_MODE,
          LLM_MODE: env.LLM_MODE,
          TELEGRAM_MODE: env.TELEGRAM_MODE,
          SCHEDULER_ENABLED: env.SCHEDULER_ENABLED,
          GEMINI_MODEL: env.GEMINI_MODEL,
          LIVE_SEND_ALLOWED_PATTERN: env.LIVE_SEND_ALLOWED_PATTERN
        },
        tools
      }
    });
  });

  return router;
}
