import pino from 'pino';
import { env } from './env.js';
import { maskPii } from '../services/piiMasker.js';

/**
 * Application logger using pino with automatic PII/secret masking.
 */
export const logger = pino({
  level: env.LOG_LEVEL,
  base: { service: 'placementpilot-backend' },
  hooks: {
    logMethod(inputArgs, method) {
      const maskedArgs = inputArgs.map((arg) => maskPii(arg));
      return method.apply(this, maskedArgs);
    }
  },
  serializers: {
    err: (err) => {
      if (!err) return err;
      return {
        type: err.name,
        message: maskPii(err.message),
        stack: env.NODE_ENV === 'production' ? undefined : maskPii(err.stack)
      };
    }
  }
});
