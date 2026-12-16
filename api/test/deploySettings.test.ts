// Settings the Docker stack and production depend on. They are set here
// BEFORE the app code is imported, the way a container's environment is.
import { afterAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.S3_PUBLIC_ENDPOINT = 'http://files.example.test:8333';
  process.env.WEB_ORIGIN = 'http://localhost:8080, http://localhost:5173/';
  process.env.COOKIE_SECURE = 'true';
});

import { config } from '../src/config/env.js';
import { pool } from '../src/db/pool.js';
import { createUploadUrl } from '../src/storage/s3.js';
import { api, resetDatabase } from './helpers.js';

afterAll(async () => {
  await pool.end();
});

describe('settings for Docker and production', () => {
  // In Docker the API reaches the file store as "seaweedfs:8333", a name the
  // browser can't use. The signature covers the address, so the link must be
  // signed for the one the browser will use.
  it('signs upload links for the address the browser uses', async () => {
    const url = new URL(await createUploadUrl('ws/doc/file.pdf', 'application/pdf'));
    expect(url.host).toBe('files.example.test:8333');
    expect(url.pathname).toBe(`/${config.storage.bucket}/ws/doc/file.pdf`);
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('accepts several web addresses for uploads, separated by commas', () => {
    expect(config.storage.webOrigins).toEqual(['http://localhost:8080', 'http://localhost:5173']);
  });

  it('can send the login cookie over HTTPS only', async () => {
    await resetDatabase();
    const res = await api()
      .post('/api/v1/auth/signup')
      .send({ email: 'secure@example.com', name: 'Secure', password: 'correct-horse-battery' })
      .expect(201);
    const raw = res.headers['set-cookie'] as unknown;
    const cookies = Array.isArray(raw) ? (raw as string[]) : [String(raw)];
    expect(cookies.find((c) => c.startsWith('refresh_token='))).toMatch(/;\s*Secure/i);
  });
});
