import { Router } from 'express';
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
        company: String(company)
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

  router.post('/', async (req, res) => {
    try {
      const result = await saveMemoryFromCorrection(req.body || {});
      if (!result.ok) {
        return res.status(result.statusCode || 400).json(result);
      }
      return res.status(201).json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  router.patch('/:id', async (req, res) => {
    try {
      const result = await updateMemory(req.params.id, req.body || {});
      if (!result.ok) {
        return res.status(result.statusCode || 400).json(result);
      }
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  router.post('/:id/deactivate', async (req, res) => {
    try {
      const result = await setMemoryActiveState(req.params.id, false);
      if (!result.ok) {
        return res.status(result.statusCode || 400).json(result);
      }
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ ok: false, error: { code: 'INTERNAL_ERROR', message: err.message } });
    }
  });

  router.post('/:id/reactivate', async (req, res) => {
    try {
      const result = await setMemoryActiveState(req.params.id, true);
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
