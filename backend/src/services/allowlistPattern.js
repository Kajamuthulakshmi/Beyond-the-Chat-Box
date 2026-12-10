/**
 * Build the default LIVE_SEND_ALLOWED_PATTERN glob from SEED_EMAIL_BASE.
 * Example: myname@gmail.com -> myname+*@gmail.com
 */
export function buildDefaultLiveAllowedPattern(seedEmailBase) {
  const clean = String(seedEmailBase || '').trim();
  const atIdx = clean.indexOf('@');
  if (atIdx <= 0) return 'placement.test+*@example.com';
  const local = clean.slice(0, atIdx).split('+')[0];
  const domain = clean.slice(atIdx + 1);
  return `${local}+*@${domain}`;
}

/**
 * Safely convert an email glob pattern (supporting * as [^@]+) into an anchored,
 * case-insensitive RegExp. Escapes all regex special characters (including "." and "+").
 */
export function globToEmailRegex(globPattern) {
  const trimmed = String(globPattern || '').trim();
  if (!trimmed) {
    throw new Error('LIVE_SEND_ALLOWED_PATTERN must not be empty');
  }

  // Escape all regex metacharacters except "*", then replace "*" with "[^@]+"
  const escaped = trimmed.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const pattern = escaped.replace(/\*/g, '[^@]+');
  return new RegExp(`^${pattern}$`, 'i');
}

/**
 * Check whether an email address matches the configured glob pattern
 * (case-insensitive after trimming).
 */
export function isEmailAllowedByPattern(email, globPattern) {
  const cleanEmail = String(email || '').trim();
  if (!cleanEmail) return false;
  const regex = globToEmailRegex(globPattern);
  return regex.test(cleanEmail);
}
