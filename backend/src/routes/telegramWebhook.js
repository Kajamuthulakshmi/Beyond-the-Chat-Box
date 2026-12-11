import { Router } from 'express';
import { handleTelegramUpdate } from '../integrations/telegramBot.js';
import { requireRole } from '../middleware/auth.js';

export function createTelegramWebhookRouter() {
  const router = Router();

  router.post('/webhook', requireRole('coordinator'), async (req, res) => {
    try {
      const result = await handleTelegramUpdate(req.body);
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
