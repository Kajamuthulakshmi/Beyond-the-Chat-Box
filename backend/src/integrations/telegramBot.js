import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { Approval } from '../models/index.js';
import { approveApproval, rejectApproval } from '../services/approvalService.js';

let pollingTimer = null;
let pollingActive = false;
let lastUpdateOffset = 0;

/**
 * Answer a Telegram callback query cleanly via Bot API fetch.
 * Never logs the endpoint URL (which embeds TELEGRAM_BOT_TOKEN).
 */
async function answerTelegramCallback({
  callbackQueryId,
  text,
  botToken = env.TELEGRAM_BOT_TOKEN,
  telegramMode = env.TELEGRAM_MODE,
  fetchImpl = fetch
}) {
  if (telegramMode !== 'live' || !botToken || !callbackQueryId) {
    return;
  }

  try {
    await fetchImpl(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        text: String(text || '').slice(0, 180)
      })
    });
  } catch (err) {
    logger.warn({ errMessage: err.message }, 'Failed to answer Telegram callback query');
  }
}

/**
 * Handle an incoming Telegram Update payload (from webhook or getUpdates polling).
 * - Authenticates callback sender chat/user ID against TELEGRAM_COORDINATOR_CHAT_ID.
 * - Atomically deduplicates callback_query.id so duplicate button taps never execute twice.
 * - Routes approve:<approvalId> and reject:<approvalId> to approvalService.
 */
export async function handleTelegramUpdate(
  update,
  {
    authorizedCoordinatorChatId = env.TELEGRAM_COORDINATOR_CHAT_ID,
    telegramMode = env.TELEGRAM_MODE,
    botToken = env.TELEGRAM_BOT_TOKEN,
    resumeOptions = {},
    gatewayOptions = {},
    fetchImpl = fetch
  } = {}
) {
  const cb = update?.callback_query;
  if (!cb) {
    return { ok: true, ignored: true, reason: 'Not a callback_query update' };
  }

  const callbackId = String(cb.id || '').trim();
  const data = String(cb.data || '').trim();
  const actorChatId = String(cb.message?.chat?.id ?? cb.from?.id ?? '').trim();

  const match = data.match(/^(approve|reject):([a-f0-9]{24})$/i);
  if (!match) {
    await answerTelegramCallback({
      callbackQueryId: callbackId,
      text: 'Invalid action payload.',
      botToken,
      telegramMode,
      fetchImpl
    });
    return {
      ok: false,
      statusCode: 400,
      error: { code: 'VALIDATION_FAILED', message: 'Unsupported Telegram callback_data format' }
    };
  }

  const action = match[1].toLowerCase();
  const approvalId = match[2];

  if (!mongoose.Types.ObjectId.isValid(approvalId)) {
    return {
      ok: false,
      statusCode: 400,
      error: { code: 'VALIDATION_FAILED', message: 'Invalid approvalId in callback_data' }
    };
  }

  // Verify coordinator authorization BEFORE mutating processedCallbackIds or state
  const allowedChatId = String(authorizedCoordinatorChatId || '').trim();
  const approvalPreview = await Approval.findById(approvalId).select('authorizedCoordinatorChatId').lean();
  const effectiveAllowed = String(approvalPreview?.authorizedCoordinatorChatId || allowedChatId || '').trim();

  if (!effectiveAllowed || !actorChatId || actorChatId !== effectiveAllowed) {
    await answerTelegramCallback({
      callbackQueryId: callbackId,
      text: 'Unauthorized coordinator.',
      botToken,
      telegramMode,
      fetchImpl
    });
    // Record audit event via approvalService by forwarding to approve/reject check or direct reject
    const authFailRes =
      action === 'approve'
        ? await approveApproval({
            approvalId,
            actorChannel: 'telegram',
            actorId: actorChatId || 'unauthorized',
            authorizedCoordinatorChatId: effectiveAllowed
          })
        : await rejectApproval({
            approvalId,
            actorChannel: 'telegram',
            actorId: actorChatId || 'unauthorized',
            authorizedCoordinatorChatId: effectiveAllowed
          });
    return authFailRes;
  }

  // Atomically deduplicate callbackQueryId to guarantee idempotency across Telegram retries
  if (callbackId) {
    const claimedCallback = await Approval.findOneAndUpdate(
      { _id: approvalId, processedCallbackIds: { $ne: callbackId } },
      { $addToSet: { processedCallbackIds: callbackId } },
      { new: true }
    );

    if (!claimedCallback) {
      await answerTelegramCallback({
        callbackQueryId: callbackId,
        text: 'Already processed.',
        botToken,
        telegramMode,
        fetchImpl
      });
      return {
        ok: true,
        duplicateCallback: true,
        approvalId,
        action
      };
    }
  }

  let result;
  if (action === 'approve') {
    result = await approveApproval({
      approvalId,
      actorChannel: 'telegram',
      actorId: actorChatId,
      authorizedCoordinatorChatId: effectiveAllowed,
      resumeOptions,
      gatewayOptions
    });
  } else {
    result = await rejectApproval({
      approvalId,
      reason: 'Rejected via Telegram button',
      actorChannel: 'telegram',
      actorId: actorChatId,
      authorizedCoordinatorChatId: effectiveAllowed
    });
  }

  await answerTelegramCallback({
    callbackQueryId: callbackId,
    text: result.ok ? `Approval ${action}d.` : result.error?.message || 'Action blocked.',
    botToken,
    telegramMode,
    fetchImpl
  });

  return result;
}

/**
 * Start single Telegram getUpdates polling loop (only when TELEGRAM_MODE=live and
 * TELEGRAM_POLLING_ENABLED=true). Safe against duplicate starts.
 */
export function startTelegramPolling({
  botToken = env.TELEGRAM_BOT_TOKEN,
  telegramMode = env.TELEGRAM_MODE,
  enabled = env.TELEGRAM_POLLING_ENABLED,
  intervalMs = 3000,
  fetchImpl = fetch
} = {}) {
  if (telegramMode !== 'live' || !enabled || !botToken) {
    logger.info({ telegramMode, enabled }, 'Telegram callback polling disabled');
    return null;
  }

  if (pollingTimer) {
    return pollingTimer;
  }

  pollingActive = true;
  const pollOnce = async () => {
    if (!pollingActive) return;
    try {
      const url = `https://api.telegram.org/bot${botToken}/getUpdates?offset=${lastUpdateOffset}&timeout=1`;
      const res = await fetchImpl(url);
      if (res.ok) {
        const payload = await res.json();
        for (const update of payload?.result || []) {
          if (typeof update.update_id === 'number') {
            lastUpdateOffset = Math.max(lastUpdateOffset, update.update_id + 1);
          }
          await handleTelegramUpdate(update, { telegramMode, botToken, fetchImpl });
        }
      }
    } catch (err) {
      logger.warn({ errMessage: err.message }, 'Telegram getUpdates poll failed');
    } finally {
      if (pollingActive) {
        pollingTimer = setTimeout(pollOnce, intervalMs);
      }
    }
  };

  pollingTimer = setTimeout(pollOnce, intervalMs);
  logger.info('Telegram callback polling started');
  return pollingTimer;
}

export function stopTelegramPolling() {
  pollingActive = false;
  if (pollingTimer) {
    clearTimeout(pollingTimer);
    pollingTimer = null;
  }
}
