import { randomUUID } from 'node:crypto';
import { config } from '../config/env.js';
import { pool, withTransaction, type Queryable } from '../db/pool.js';
import { conflict, isPgError, notFound, PG_UNIQUE_VIOLATION, unauthorized } from '../lib/errors.js';
import { hashPassword, verifyAgainstDummyHash, verifyPassword } from './passwords.js';
import { generateRefreshToken, hashToken, signAccessToken } from './tokens.js';

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  createdAt: Date;
}

export interface IssuedTokens {
  accessToken: string;
  accessExpiresIn: number;
  refreshToken: string;
  refreshExpiresAt: Date;
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  created_at: Date;
}

// Only these columns ever leave the service. password_hash never does.
const toPublicUser = (row: Pick<UserRow, 'id' | 'email' | 'name' | 'created_at'>): PublicUser => ({
  id: row.id,
  email: row.email,
  name: row.name,
  createdAt: row.created_at,
});

export async function signup(input: { email: string; name: string; password: string }): Promise<PublicUser> {
  const passwordHash = await hashPassword(input.password);
  try {
    const { rows } = await pool.query<UserRow>(
      `INSERT INTO users (email, name, password_hash)
       VALUES ($1, $2, $3)
       RETURNING id, email, name, created_at`,
      [input.email, input.name, passwordHash],
    );
    return toPublicUser(rows[0]!);
  } catch (err) {
    // The UNIQUE constraint is the real guard against duplicates. Checking
    // "does this email exist?" first would still allow a race between two requests.
    if (isPgError(err, PG_UNIQUE_VIOLATION)) {
      throw conflict('An account with this email already exists.');
    }
    throw err;
  }
}

export async function login(input: { email: string; password: string }): Promise<PublicUser> {
  const { rows } = await pool.query<UserRow>(
    'SELECT id, email, name, password_hash, created_at FROM users WHERE email = $1',
    [input.email],
  );
  const user = rows[0];

  if (!user) {
    await verifyAgainstDummyHash(input.password);
    throw unauthorized('Invalid email or password.');
  }
  if (!(await verifyPassword(user.password_hash, input.password))) {
    // Same message as above: don't tell an attacker which part was wrong.
    throw unauthorized('Invalid email or password.');
  }
  return toPublicUser(user);
}

export async function getUserById(userId: string): Promise<PublicUser> {
  const { rows } = await pool.query<UserRow>('SELECT id, email, name, created_at FROM users WHERE id = $1', [
    userId,
  ]);
  if (!rows[0]) throw notFound('User not found.');
  return toPublicUser(rows[0]);
}

/** Creates a new access token and stores a new refresh token. */
export async function issueTokens(userId: string, familyId: string = randomUUID(), db: Queryable = pool) {
  const refreshToken = generateRefreshToken();
  const refreshExpiresAt = new Date(Date.now() + config.auth.refreshTtlDays * 24 * 60 * 60 * 1000);

  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [userId, familyId, hashToken(refreshToken), refreshExpiresAt],
  );

  const tokens: IssuedTokens = {
    accessToken: signAccessToken(userId),
    accessExpiresIn: config.auth.accessTtlSeconds,
    refreshToken,
    refreshExpiresAt,
  };
  return { tokens, refreshTokenId: rows[0]!.id };
}

interface RefreshRow {
  id: string;
  user_id: string;
  family_id: string;
  expires_at: Date;
  revoked_at: Date | null;
}

type RotateOutcome = { ok: true; tokens: IssuedTokens } | { ok: false; reason: 'unknown' | 'reused' | 'expired' };

/**
 * Refresh token rotation: every refresh gives a NEW refresh token and
 * revokes the old one. If an already-revoked token shows up again, someone
 * is using a copied token, so we revoke the whole family (every session that
 * came from that login) and the real user has to log in again.
 */
export async function rotateRefreshToken(rawToken: string): Promise<IssuedTokens> {
  const outcome = await withTransaction<RotateOutcome>(async (client) => {
    // FOR UPDATE locks the row, so two refreshes with the same token
    // run one after the other instead of both succeeding.
    const { rows } = await client.query<RefreshRow>(
      `SELECT id, user_id, family_id, expires_at, revoked_at
       FROM refresh_tokens
       WHERE token_hash = $1
       FOR UPDATE`,
      [hashToken(rawToken)],
    );
    const current = rows[0];

    if (!current) return { ok: false, reason: 'unknown' };

    if (current.revoked_at) {
      await client.query(
        'UPDATE refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL',
        [current.family_id],
      );
      // Return instead of throwing, so this revoke is COMMITTED, not rolled back.
      return { ok: false, reason: 'reused' };
    }

    if (current.expires_at.getTime() <= Date.now()) return { ok: false, reason: 'expired' };

    const { tokens, refreshTokenId } = await issueTokens(current.user_id, current.family_id, client);
    await client.query('UPDATE refresh_tokens SET revoked_at = now(), replaced_by = $2 WHERE id = $1', [
      current.id,
      refreshTokenId,
    ]);
    return { ok: true, tokens };
  });

  if (!outcome.ok) throw unauthorized('Your session has ended. Please log in again.');
  return outcome.tokens;
}

/** Logout: revoke the token's whole family, ending this login session. */
export async function revokeRefreshTokenFamily(rawToken: string): Promise<void> {
  await pool.query(
    `UPDATE refresh_tokens SET revoked_at = now()
     WHERE revoked_at IS NULL
       AND family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = $1)`,
    [hashToken(rawToken)],
  );
}
