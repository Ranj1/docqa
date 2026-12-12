import { createHash, randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config/env.js';
import { AppError, unauthorized } from '../lib/errors.js';

const ISSUER = 'docqa-api';
const AUDIENCE = 'docqa';

/**
 * Access token: a short-lived JWT (15 minutes by default) sent in the
 * Authorization header. The server doesn't store it; it only checks the
 * signature. Because it can't be cancelled early, we keep it short.
 */
export function signAccessToken(userId: string): string {
  return jwt.sign({}, config.auth.accessSecret, {
    algorithm: 'HS256',
    subject: userId,
    expiresIn: config.auth.accessTtlSeconds,
    issuer: ISSUER,
    audience: AUDIENCE,
  });
}

export function verifyAccessToken(token: string): { userId: string } {
  try {
    const payload = jwt.verify(token, config.auth.accessSecret, {
      // Only accept the algorithm we sign with. This blocks tricks like a
      // token that says "alg: none" or uses a different algorithm.
      algorithms: ['HS256'],
      issuer: ISSUER,
      audience: AUDIENCE,
    });
    if (typeof payload === 'string' || typeof payload.sub !== 'string') {
      throw unauthorized('Invalid access token.');
    }
    return { userId: payload.sub };
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      // A separate code tells the client: call /auth/refresh, then retry.
      throw new AppError(401, 'TOKEN_EXPIRED', 'Your access token has expired.');
    }
    throw unauthorized('Invalid access token.');
  }
}

/**
 * Refresh token: a long random string (256 bits), NOT a JWT.
 * It lives in an httpOnly cookie, so page JavaScript can't read it.
 * The server stores its hash, so it CAN be cancelled (logout, theft).
 */
export function generateRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * SHA-256 is fine here (unlike passwords): the token is 256 random bits, so
 * guessing it is impossible, and an unsalted hash lets us look it up by value.
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
