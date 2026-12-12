import type { Request, RequestHandler } from 'express';
import { verifyAccessToken } from '../auth/tokens.js';
import { unauthorized } from '../lib/errors.js';

/** Checks the "Authorization: Bearer <token>" header and sets req.user. */
export const requireAuth: RequestHandler = (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw unauthorized();
  }
  const { userId } = verifyAccessToken(header.slice('Bearer '.length).trim());
  req.user = { id: userId };
  next();
};

/** Reads req.user in a route that runs after requireAuth. */
export function currentUser(req: Request): { id: string } {
  if (!req.user) throw unauthorized();
  return req.user;
}
