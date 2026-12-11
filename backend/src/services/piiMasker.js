/**
 * Recursive PII & secret masking utilities.
 * Applied to both pino application logs and MongoDB AuditEvent records.
 */

const EMAIL_REGEX = /([a-zA-Z0-9._%+-])([a-zA-Z0-9._%+-]*)(@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g;
// Matches international & Indian phone formats (+91 9876543210, +91-98765-43210, 09876543210,
// 98765 43210, (044) 2234-5678, etc.) while avoiding ISO YYYY-MM-DD dates.
const PHONE_REGEX = /(?:^|(?<=[\s,(:\["']))(?!\d{4}-\d{2}-\d{2}\b)(?:(?:\+?91|0)[\s.-]?[6-9]\d{4}[\s.-]?\d{5}|[6-9]\d{4}[\s.-]?\d{5}|(?:\+\d{1,3}[\s.-]?)?\(?\d{3,5}\)?[\s.-]?\d{3,4}[\s.-]?\d{4})(?=$|[\s,;.)\]"'])/g;
const MONGO_URI_REGEX = /(mongodb(?:\+srv)?:\/\/)([^:@\s]+):([^@\s]+)@([^\s/?]+)/gi;
const TELEGRAM_BOT_URL_REGEX = /(https?:\/\/api\.telegram\.org\/bot)([^\s/?]+)/gi;

const SECRET_KEYS = new Set([
  'password',
  'passwordhash',
  'password_hash',
  'secret',
  'jwtsecret',
  'jwt_secret',
  'token',
  'apikey',
  'api_key',
  'refreshtoken',
  'refresh_token',
  'authorization',
  'mongodb_uri',
  'mongodb_test_uri'
]);

// Identifier fields must never have digits masked by phone regex
const IDENTIFIER_KEYS = new Set([
  'runid',
  'stepid',
  'toolname',
  'gmailmessageid',
  'approvalid',
  'memoryid',
  'sourcerunid',
  'currentrunid',
  'actorid',
  'userid',
  'coordinatorid',
  'approvedby',
  'rejectedby',
  'editedby',
  'createdby',
  'updatedby',
  'circularid',
  'rollno',
  'event'
]);

/**
 * Mask a single string for MongoDB credentials, emails, and phone numbers.
 */
export function maskPiiString(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(TELEGRAM_BOT_URL_REGEX, (_match, prefix) => `${prefix}****`)
    .replace(MONGO_URI_REGEX, (_match, scheme, user, _pass, host) => `${scheme}${user}:****@${host}`)
    .replace(EMAIL_REGEX, (_match, first, rest, domain) => {
      const stars = rest.length > 0 ? '***' : '*';
      return `${first}${stars}${domain}`;
    })
    .replace(PHONE_REGEX, (match) => {
      const digits = match.replace(/\D/g, '');
      if (digits.length < 7) return match;
      const tail = digits.slice(-4);
      return `${'*'.repeat(Math.max(4, digits.length - 4))}${tail}`;
    });
}

/**
 * Recursively mask PII in plain objects, arrays, and strings.
 * Handles circular references safely.
 */
export function maskPii(input, seen = new WeakSet()) {
  if (input === null || input === undefined) return input;
  if (typeof input === 'string') return maskPiiString(input);
  if (typeof input !== 'object') return input;
  if (input instanceof Date || input._bsontype === 'ObjectId') return input;
  if (seen.has(input)) return '[Circular]';

  seen.add(input);

  if (Array.isArray(input)) {
    return input.map((item) => maskPii(item, seen));
  }

  const out = {};
  for (const [key, val] of Object.entries(input)) {
    const normalizedKey = key.toLowerCase();
    if (SECRET_KEYS.has(normalizedKey)) {
      out[key] = '[REDACTED]';
    } else if (IDENTIFIER_KEYS.has(normalizedKey)) {
      out[key] = val;
    } else if (normalizedKey === 'phone' || normalizedKey === 'mobile') {
      out[key] = typeof val === 'string' ? `******${val.slice(-4)}` : '[REDACTED]';
    } else {
      out[key] = maskPii(val, seen);
    }
  }
  return out;
}
