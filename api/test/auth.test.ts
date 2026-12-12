import jwt from 'jsonwebtoken';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { api, bearer, createUser, refreshCookieFrom, resetDatabase } from './helpers.js';

beforeEach(resetDatabase);
afterAll(() => pool.end());

describe('POST /auth/signup', () => {
  it('creates a user, returns an access token and sets a safe refresh cookie', async () => {
    const res = await api()
      .post('/api/v1/auth/signup')
      .send({ email: '  Ranj@Example.COM ', name: 'Ranj', password: 'correct-horse-battery' })
      .expect(201);

    expect(res.body.user).toMatchObject({ email: 'ranj@example.com', name: 'Ranj' });
    expect(res.body.user).not.toHaveProperty('password_hash');
    expect(res.body.accessToken).toEqual(expect.any(String));
    expect(res.body.expiresIn).toBe(900);

    const setCookie = (res.headers['set-cookie'] as unknown as string[]).join(';');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Path=/api/v1/auth');
  });

  it('stores an argon2id hash, never the plain password', async () => {
    await createUser('Asha');
    const { rows } = await pool.query<{ password_hash: string }>('SELECT password_hash FROM users');
    expect(rows[0]!.password_hash).toMatch(/^\$argon2id\$/);
    expect(rows[0]!.password_hash).not.toContain('correct-horse-battery');
  });

  it('rejects a second account with the same email, in any letter case', async () => {
    const body = { email: 'dup@example.com', name: 'A', password: 'correct-horse-battery' };
    await api().post('/api/v1/auth/signup').send(body).expect(201);
    const res = await api()
      .post('/api/v1/auth/signup')
      .send({ ...body, email: 'DUP@example.com' })
      .expect(409);
    expect(res.body.error.code).toBe('CONFLICT');
  });

  it('returns every invalid field at once', async () => {
    const res = await api()
      .post('/api/v1/auth/signup')
      .send({ email: 'not-an-email', name: '', password: 'short' })
      .expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details.map((d: { field: string }) => d.field).sort()).toEqual(['email', 'name', 'password']);
  });
});

describe('POST /auth/login', () => {
  it('logs in with the right password', async () => {
    const user = await createUser('Ravi');
    const res = await api()
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: 'correct-horse-battery' })
      .expect(200);
    expect(res.body.user.id).toBe(user.id);
    expect(refreshCookieFrom(res)).toBeDefined();
  });

  it('gives the same error for a wrong password and an unknown email', async () => {
    const user = await createUser('Meena');
    const wrongPassword = await api()
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: 'wrong-password' })
      .expect(401);
    const unknownEmail = await api()
      .post('/api/v1/auth/login')
      .send({ email: 'nobody@example.com', password: 'wrong-password' })
      .expect(401);
    expect(wrongPassword.body).toEqual(unknownEmail.body);
  });
});

describe('GET /auth/me (access tokens)', () => {
  it('returns the user for a valid token', async () => {
    const user = await createUser('Kiran');
    const res = await api().get('/api/v1/auth/me').set(bearer(user.token)).expect(200);
    expect(res.body.user.id).toBe(user.id);
  });

  it('rejects a missing token', async () => {
    await api().get('/api/v1/auth/me').expect(401);
  });

  it('rejects a token whose signature was changed', async () => {
    const user = await createUser('Kiran');
    const tampered = `${user.token.slice(0, -4)}AAAA`;
    await api().get('/api/v1/auth/me').set(bearer(tampered)).expect(401);
  });

  it('rejects an unsigned "alg: none" token', async () => {
    const user = await createUser('Kiran');
    const unsigned = jwt.sign({}, '', { algorithm: 'none', subject: user.id, issuer: 'docqa-api', audience: 'docqa' });
    await api().get('/api/v1/auth/me').set(bearer(unsigned)).expect(401);
  });

  it('tells the client when a token has expired, so it can refresh', async () => {
    const user = await createUser('Kiran');
    const expired = jwt.sign({}, process.env.JWT_ACCESS_SECRET!, {
      algorithm: 'HS256',
      subject: user.id,
      issuer: 'docqa-api',
      audience: 'docqa',
      expiresIn: -10,
    });
    const res = await api().get('/api/v1/auth/me').set(bearer(expired)).expect(401);
    expect(res.body.error.code).toBe('TOKEN_EXPIRED');
  });
});

describe('POST /auth/refresh (rotation)', () => {
  it('swaps the refresh token for a new one and a new access token', async () => {
    const user = await createUser('Divya');
    const res = await api().post('/api/v1/auth/refresh').set('Cookie', user.cookie).expect(200);

    expect(res.body.accessToken).toEqual(expect.any(String));
    const newCookie = refreshCookieFrom(res);
    expect(newCookie).toBeDefined();
    expect(newCookie).not.toBe(user.cookie);

    await api().get('/api/v1/auth/me').set(bearer(res.body.accessToken)).expect(200);
    await api().post('/api/v1/auth/refresh').set('Cookie', newCookie!).expect(200);
  });

  it('treats reuse of an old refresh token as theft and ends the whole session', async () => {
    const user = await createUser('Divya');
    const first = await api().post('/api/v1/auth/refresh').set('Cookie', user.cookie).expect(200);
    const newCookie = refreshCookieFrom(first)!;

    // An attacker replays the old token...
    await api().post('/api/v1/auth/refresh').set('Cookie', user.cookie).expect(401);
    // ...so the newest token stops working too.
    await api().post('/api/v1/auth/refresh').set('Cookie', newCookie).expect(401);
  });

  it('does not touch other login sessions of the same user', async () => {
    const user = await createUser('Divya');
    const secondLogin = await api()
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: 'correct-horse-battery' })
      .expect(200);

    await api().post('/api/v1/auth/refresh').set('Cookie', user.cookie).expect(200);
    await api().post('/api/v1/auth/refresh').set('Cookie', user.cookie).expect(401); // reuse in session 1

    await api().post('/api/v1/auth/refresh').set('Cookie', refreshCookieFrom(secondLogin)!).expect(200);
  });

  it('rejects a request with no cookie or an unknown token', async () => {
    await api().post('/api/v1/auth/refresh').expect(401);
    await api().post('/api/v1/auth/refresh').set('Cookie', 'refresh_token=made-up').expect(401);
  });

  it('rejects an expired refresh token', async () => {
    const user = await createUser('Divya');
    await pool.query(`UPDATE refresh_tokens SET expires_at = now() - interval '1 minute'`);
    await api().post('/api/v1/auth/refresh').set('Cookie', user.cookie).expect(401);
  });

  it('lets only one of two refreshes with the same token succeed', async () => {
    const user = await createUser('Divya');
    const results = await Promise.all([
      api().post('/api/v1/auth/refresh').set('Cookie', user.cookie),
      api().post('/api/v1/auth/refresh').set('Cookie', user.cookie),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
  });
});

describe('POST /auth/logout', () => {
  it('ends the session and clears the cookie', async () => {
    const user = await createUser('Neha');
    const res = await api().post('/api/v1/auth/logout').set('Cookie', user.cookie).expect(204);
    expect((res.headers['set-cookie'] as unknown as string[]).join(';')).toMatch(/refresh_token=;/);

    await api().post('/api/v1/auth/refresh').set('Cookie', user.cookie).expect(401);
  });

  it('succeeds even without a cookie', async () => {
    await api().post('/api/v1/auth/logout').expect(204);
  });
});
