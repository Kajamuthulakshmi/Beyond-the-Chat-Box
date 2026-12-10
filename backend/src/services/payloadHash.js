import crypto from 'node:crypto';

/**
 * Normalize recipients before hashing and allowlist checks:
 * trim fields, lowercase email, deduplicate by email, and sort canonically.
 */
export function normalizeRecipients(recipients = []) {
  const byEmail = new Map();

  for (const r of recipients) {
    const email = String(r?.email ?? '').trim().toLowerCase();
    if (!email) continue;
    if (!byEmail.has(email)) {
      byEmail.set(email, {
        rollNo: String(r?.rollNo ?? '').trim(),
        name: String(r?.name ?? '').trim(),
        email
      });
    }
  }

  return [...byEmail.values()].sort(
    (a, b) => a.email.localeCompare(b.email) || a.rollNo.localeCompare(b.rollNo)
  );
}

/**
 * Compute a deterministic SHA-256 hash binding an approval to all
 * security-relevant payload fields:
 * runId, stepId, toolName, subject, bodyTemplate, and normalized recipients.
 */
export function computeApprovalPayloadHash({
  runId,
  stepId,
  stepIndex,
  toolName,
  subject,
  bodyTemplate,
  recipients = []
}) {
  const resolvedStepId = String(stepId ?? stepIndex ?? '');
  const canonicalRecipients = normalizeRecipients(recipients);

  const canonicalObject = {
    runId: String(runId ?? ''),
    stepId: resolvedStepId,
    toolName: String(toolName ?? ''),
    subject: String(subject ?? ''),
    bodyTemplate: String(bodyTemplate ?? ''),
    recipients: canonicalRecipients
  };

  return crypto.createHash('sha256').update(JSON.stringify(canonicalObject)).digest('hex');
}
