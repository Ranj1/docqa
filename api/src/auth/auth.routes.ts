import { Router, type CookieOptions, type Response } from 'express';
import { config } from '../config/env.js';
import { unauthorized } from '../lib/errors.js';
import { currentUser, requireAuth } from '../middleware/requireAuth.js';
import { loginLimit, signupLimit } from '../rateLimit/limits.js';
import { loginSchema, signupSchema } from './auth.schemas.js';
import {
  getUserById,
  issueTokens,
  login,
  revokeRefreshTokenFamily,
  rotateRefreshToken,
  signup,
  type IssuedTokens,
  type PublicUser,
} from './auth.service.js';

export const REFRESH_COOKIE = 'refresh_token';

const refreshCookieOptions: CookieOptions = {
  httpOnly: true, // page JavaScript can't read it, so an XSS bug can't steal it
  secure: config.auth.cookieSecure, // HTTPS only (COOKIE_SECURE, default: in production)
  sameSite: 'strict', // not sent on requests started by other sites (blocks CSRF)
  path: '/api/v1/auth', // only sent to auth routes, not to every API call
};

function sendSession(res: Response, status: number, user: PublicUser, tokens: IssuedTokens) {
  res.cookie(REFRESH_COOKIE, tokens.refreshToken, { ...refreshCookieOptions, expires: tokens.refreshExpiresAt });
  res.status(status).json({
    user,
    accessToken: tokens.accessToken,
    expiresIn: tokens.accessExpiresIn,
  });
}

function readRefreshCookie(cookies: Record<string, unknown> | undefined): string | undefined {
  const value = cookies?.[REFRESH_COOKIE];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export const authRouter = Router();

authRouter.post('/signup', signupLimit, async (req, res) => {
  const input = signupSchema.parse(req.body);
  //console.log('Signup input:', input);
  const user = await signup(input);
  const { tokens } = await issueTokens(user.id);
  sendSession(res, 201, user, tokens);
});

authRouter.post('/login', loginLimit, async (req, res) => {
  const input = loginSchema.parse(req.body);
  const user = await login(input);
  const { tokens } = await issueTokens(user.id);
  sendSession(res, 200, user, tokens);
});

authRouter.post('/refresh', async (req, res) => {
  const rawToken = readRefreshCookie(req.cookies);
  if (!rawToken) throw unauthorized('No session. Please log in.');

  try {
    const tokens = await rotateRefreshToken(rawToken);
    res.cookie(REFRESH_COOKIE, tokens.refreshToken, { ...refreshCookieOptions, expires: tokens.refreshExpiresAt });
    res.json({ accessToken: tokens.accessToken, expiresIn: tokens.accessExpiresIn });
  } catch (err) {
    res.clearCookie(REFRESH_COOKIE, refreshCookieOptions);
    throw err;
  }
});

authRouter.post('/logout', async (req, res) => {
  // Works even with an expired access token: logout must always succeed.
  const rawToken = readRefreshCookie(req.cookies);
  if (rawToken) await revokeRefreshTokenFamily(rawToken);
  res.clearCookie(REFRESH_COOKIE, refreshCookieOptions);
  res.status(204).end();
});

authRouter.get('/me', requireAuth, async (req, res) => {
  const user = await getUserById(currentUser(req).id);
  res.json({ user });
});
