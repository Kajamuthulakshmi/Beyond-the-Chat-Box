import { Router } from 'express';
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

  router.post('/:id/edit', async (req, res) => {
    try {
      const { subject, bodyTemplate, actorId = 'dashboard-coordinator' } = req.body || {};
      const result = await editApproval({
        approvalId: req.params.id,
        subject,
        bodyTemplate,
        actorChannel: 'dashboard',
        actorId
      });
      if (!result.ok) {
        return res.status(result.statusCode || 400).json(result);
      }
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  router.post('/:id/approve', async (req, res) => {
    try {
      const { actorId = 'dashboard-coordinator', runId = null, stepId = null, resume = true } = req.body || {};
      const result = await approveApproval({
        approvalId: req.params.id,
        actorChannel: 'dashboard',
        actorId,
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

  router.post('/:id/reject', async (req, res) => {
    try {
      const {
        reason = 'Rejected by coordinator',
        actorId = 'dashboard-coordinator',
        runId = null,
        stepId = null
      } = req.body || {};
      const result = await rejectApproval({
        approvalId: req.params.id,
        reason,
        actorChannel: 'dashboard',
        actorId,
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
