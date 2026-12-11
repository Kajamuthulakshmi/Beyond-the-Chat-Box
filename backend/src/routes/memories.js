import { Router } from 'express';
import { requireRole } from '../middleware/auth.js';
import {
  getMemoryDetails,
  listMemories,
  saveMemoryFromCorrection,
  setMemoryActiveState,
  updateMemory
} from '../memory/memoryService.js';

export function createMemoriesRouter() {
  const router = Router();

  router.get('/', async (req, res) => {
    try {
      const { active = 'true', scope = '', company = '' } = req.query;
      const memories = await listMemories({
        active: String(active),
        scope: String(scope),
        company: String(company),
        coordinatorId: req.user?.role === 'coordinator' ? req.user.id : null
      });
      res.json({ ok: true, memories });
    } catch (err) {
      res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  router.get('/:id', async (req, res) => {
    try {
      const result = await getMemoryDetails(req.params.id);
      if (!result.ok) {
        return res.status(result.statusCode || 400).json(result);
      }
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  router.post('/', requireRole('coordinator'), async (req, res) => {
    try {
      const result = await saveMemoryFromCorrection(req.body || {}, {
        actor: `user:${req.user.id}`,
        userId: req.user.id,
        actorRole: req.user.role
      });
      if (!result.ok) {
        return res.status(result.statusCode || 400).json(result);
      }
      return res.status(201).json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  router.patch('/:id', requireRole('coordinator'), async (req, res) => {
    try {
      const result = await updateMemory(req.params.id, req.body || {}, {
        actor: `user:${req.user.id}`,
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

  router.post('/:id/deactivate', requireRole('coordinator'), async (req, res) => {
    try {
      const result = await setMemoryActiveState(req.params.id, false, {
        actor: `user:${req.user.id}`,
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

  router.post('/:id/reactivate', requireRole('coordinator'), async (req, res) => {
    try {
      const result = await setMemoryActiveState(req.params.id, true, {
        actor: `user:${req.user.id}`,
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

  return router;
}
