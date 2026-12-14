import type { Request } from 'express';
import { currentUser } from '../middleware/requireAuth.js';
import { rateLimit } from './rateLimit.js';

// The limits used by the routes. The numbers live in config/env.ts.

/** Questions: per person, across all their workspaces. */
export const askLimit = rateLimit(
  (req) => [{ rule: 'ask', key: currentUser(req).id }],
  (wait) => `You're asking questions too quickly. Try again in ${wait}.`,
);

/** Starting uploads: per person. */
export const uploadLimit = rateLimit(
  (req) => [{ rule: 'upload', key: currentUser(req).id }],
  (wait) => `Too many uploads in the last hour. Try again in ${wait}.`,
);

/** Login attempts: per email AND per IP address. */
export const loginLimit = rateLimit(
  (req) => [
    { rule: 'loginEmail', key: emailOf(req) },
    { rule: 'authIp', key: req.ip ?? 'unknown' },
  ],
  (wait) => `Too many login attempts. Try again in ${wait}.`,
);

/** Signups: per IP address (stops scripts creating thousands of accounts). */
export const signupLimit = rateLimit(
  (req) => [{ rule: 'authIp', key: req.ip ?? 'unknown' }],
  (wait) => `Too many attempts from your network. Try again in ${wait}.`,
);

function emailOf(req: Request): string {
  const email: unknown = (req.body as { email?: unknown } | undefined)?.email;
  return typeof email === 'string' ? email.trim().toLowerCase() : 'unknown';
}
