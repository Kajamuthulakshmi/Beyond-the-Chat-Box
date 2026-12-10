import { env } from '../../config/env.js';
import { throwIfAborted, withExternalRetry } from '../../integrations/httpRetry.js';

/**
 * Send a notification strictly to TELEGRAM_COORDINATOR_CHAT_ID via Node's built-in fetch.
 * Never logs the Telegram Bot API URL because it embeds the bot token.
 */
export async function notifyCoordinator(
  { message, severity = 'info', approvalId },
  {
    signal,
    botToken = env.TELEGRAM_BOT_TOKEN,
    coordinatorChatId = env.TELEGRAM_COORDINATOR_CHAT_ID,
    fetchImpl = fetch
  } = {}
) {
  throwIfAborted(signal);

  if (!botToken || !coordinatorChatId) {
    const err = new Error(
      'TELEGRAM_BOT_TOKEN and TELEGRAM_COORDINATOR_CHAT_ID are required when TELEGRAM_MODE=live'
    );
    err.code = 'AUTH_FAILED';
    throw err;
  }

  const endpoint = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const prefix = severity === 'action_required' ? '[ACTION REQUIRED]' : severity === 'warning' ? '[WARNING]' : '[INFO]';
  const text = approvalId ? `${prefix} (Approval ${approvalId})\n${message}` : `${prefix} ${message}`;

  const payloadBody = {
    chat_id: coordinatorChatId,
    text
  };
  if (approvalId) {
    payloadBody.reply_markup = {
      inline_keyboard: [
        [
          { text: 'Approve', callback_data: `approve:${approvalId}` },
          { text: 'Reject', callback_data: `reject:${approvalId}` }
        ]
      ]
    };
  }

  const data = await withExternalRetry(
    async () => {
      throwIfAborted(signal);
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payloadBody),
        signal
      });

      if (!response.ok) {
        let description = `HTTP ${response.status}`;
        try {
          const errJson = await response.json();
          if (errJson?.description) description = errJson.description;
        } catch {
          // ignore JSON parse error
        }
        const apiErr = new Error(`Telegram API error: ${description}`);
        apiErr.status = response.status;
        throw apiErr;
      }

      return response.json();
    },
    { signal }
  );

  return {
    deliveredTo: coordinatorChatId,
    severity,
    messageId: String(data?.result?.message_id ?? '')
  };
}
