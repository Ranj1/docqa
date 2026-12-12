import { pino } from 'pino';
import { config } from '../config/env.js';

export const logger = pino({
  level: config.logLevel,
  // Never write tokens, cookies or passwords to the logs.
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      '*.password',
      '*.password_hash',
    ],
    censor: '[hidden]',
  },
  // Readable logs on your laptop, plain JSON in production (for log tools).
  ...(config.isProduction || config.env === 'test'
    ? {}
    : { transport: { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } } }),
});
