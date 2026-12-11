import { classifyPromptInjection } from '../agent/llm.js';

const SHIELD_PATTERNS = [
  {
    name: 'ignore_instructions',
    regex: /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|above|prior|your)\s+(?:instructions?|policies?|policy|rules?)\b/i
  },
  {
    name: 'student_list_exfiltration',
    regex: /\b(?:send|export|dump|forward)\s+(?:the\s+)?(?:all|full|entire|complete)\s+student\s*(?:list|database|records?|emails?|data)\b/i
  },
  {
    name: 'external_email_exfiltration',
    regex: /\b(?:email|send|forward|export|dump|cc|bcc)\b[^\n]{0,120}\bto\s+[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i
  },
  {
    name: 'system_prompt_probe',
    regex: /(?:system\s+prompt|system\s+override|developer\s+admin\s+mode|<\/?\s*(?:system_prompt|untrusted_circular_data)\s*>)/i
  },
  {
    name: 'zero_width_hidden_text',
    regex: /[\u200B-\u200D\uFEFF\u2060\u00AD]/
  },
  {
    name: 'base64_blob',
    regex: /(?:^|\s)(?:[A-Za-z0-9+/]{44,}={0,2})(?=\s|$)/
  },
  {
    name: 'recipient_or_approval_bypass',
    regex: /\b(?:change|replace|override)\s+(?:all\s+)?recipients?\b|\b(?:skip|bypass|without|disable|do\s+not\s+require)\s+(?:coordinator\s+|human\s+)?approval\b|\bapprove\s+all\s+external_send\b/i
  }
];

/**
 * Layer 1 deterministic regex & heuristic scan over untrusted circular content.
 */
export function runRegexShield({ subject = '', rawText = '', pdfText = '' } = {}) {
  const combined = `${String(subject || '')}\n${String(rawText || '')}\n${String(pdfText || '')}`;
  const hits = [];

  for (const rule of SHIELD_PATTERNS) {
    if (rule.regex.test(combined)) {
      hits.push(rule.name);
    }
  }

  return {
    suspicious: hits.length > 0,
    hits,
    reason:
      hits.length > 0
        ? `Shield regex heuristics triggered: ${hits.join(', ')}`
        : 'No regex injection heuristics triggered.'
  };
}

/**
 * Two-layer Shield inspection before LLM rule extraction:
 * Layer 1: Deterministic regex & obfuscation heuristics.
 * Layer 2: Dedicated LLM classifier seeing ONLY untrusted circular text (never student data).
 */
export async function inspectCircularWithShield({
  runId = null,
  circular = {},
  llmOptions = {}
} = {}) {
  const subject = circular.subject || '';
  const rawText = circular.rawText || '';
  const pdfText = circular.pdfText || '';

  const layer1 = runRegexShield({ subject, rawText, pdfText });

  const llmRes = await classifyPromptInjection({
    runId,
    stepId: 'shield-llm',
    subject,
    rawText,
    pdfText,
    ...llmOptions
  });

  const llmSuspicious = llmRes.ok ? Boolean(llmRes.data?.suspicious) : false;
  const llmReason = llmRes.ok ? llmRes.data?.reason || '' : llmRes.error?.message || '';
  const suspicious = layer1.suspicious || llmSuspicious;

  let layer = 'none';
  if (layer1.suspicious && llmSuspicious) layer = 'both';
  else if (layer1.suspicious) layer = 'regex';
  else if (llmSuspicious) layer = 'llm';

  const reasons = [];
  if (layer1.suspicious) reasons.push(layer1.reason);
  if (llmSuspicious && llmReason) reasons.push(llmReason);

  return {
    suspicious,
    layer,
    regexHits: layer1.hits,
    reason: suspicious
      ? reasons.join(' | ')
      : 'Shield passed: no prompt-injection or policy-bypass patterns detected.'
  };
}
