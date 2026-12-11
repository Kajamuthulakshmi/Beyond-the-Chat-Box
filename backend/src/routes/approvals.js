import { Router } from 'express';
import { requireRole } from '../middleware/auth.js';
import {
  approveApproval,
  editApproval,
  getApprovalDetails,
  listApprovals,
  rejectApproval
} from '../services/approvalService.js';

export function createApprovalsRouter() {
  const router = Router();

  router.get('/', async (req, res) => {
    try {
      const status = req.query.status ? String(req.query.status) : 'pending';
      const approvals = await listApprovals({ status });
      res.json({ ok: true, approvals });
    } catch (err) {
      res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  router.get('/:id', async (req, res) => {
    try {
      const result = await getApprovalDetails(req.params.id);
      if (!result.ok) {
        return res.status(result.statusCode || 400).json(result);
      }
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  router.post('/:id/edit', requireRole('coordinator'), async (req, res) => {
    try {
      const { subject, bodyTemplate } = req.body || {};
      const result = await editApproval({
        approvalId: req.params.id,
        subject,
        bodyTemplate,
        actorChannel: 'dashboard',
        actorId: req.user.id,
        userId: req.user.id,
        actorRole: req.user.role
      });
      if (!result.ok) {
        return res.status(result.statusCode || 400).json(result);
      }
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  router.post('/:id/approve', requireRole('coordinator'), async (req, res) => {
    try {
      const { runId = null, stepId = null, resume = true } = req.body || {};
      const result = await approveApproval({
        approvalId: req.params.id,
        actorChannel: 'dashboard',
        actorId: req.user.id,
        userId: req.user.id,
        actorRole: req.user.role,
        expectedRunId: runId,
        expectedStepId: stepId,
        resume
      });
      if (!result.ok) {
        return res.status(result.statusCode || 400).json(result);
      }
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  router.post('/:id/reject', requireRole('coordinator'), async (req, res) => {
    try {
      const {
        reason = 'Rejected by coordinator',
        runId = null,
        stepId = null
      } = req.body || {};
      const result = await rejectApproval({
        approvalId: req.params.id,
        reason,
        actorChannel: 'dashboard',
        actorId: req.user.id,
        userId: req.user.id,
        actorRole: req.user.role,
        expectedRunId: runId,
        expectedStepId: stepId
      });
      if (!result.ok) {
        return res.status(result.statusCode || 400).json(result);
      }
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  return router;
}
