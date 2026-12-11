/**
 * Safety PII masking facade — reuses the core recursive PII/secret masker
 * from services/piiMasker.js so application logs, AuditEvents, and safety helpers
 * apply identical rules and always return a masked copy without mutating inputs.
 */
export { maskPii, maskPiiString } from '../services/piiMasker.js';
