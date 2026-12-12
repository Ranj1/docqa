import argon2 from 'argon2';

/**
 * argon2id is the password hashing method OWASP recommends today.
 * It is slow on purpose and uses a lot of memory, so guessing passwords
 * from a stolen database is very expensive. The salt is random per password
 * and is stored inside the hash string itself.
 */
export function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, { type: argon2.argon2id });
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

/**
 * When someone logs in with an email that doesn't exist, we still run a
 * password check against this hash. That way "unknown email" and "wrong
 * password" take about the same time, and an attacker can't use response
 * time to find out which emails are registered.
 */
let dummyHashPromise: Promise<string> | undefined;

export async function verifyAgainstDummyHash(password: string): Promise<void> {
  dummyHashPromise ??= hashPassword('dummy-password-for-timing');
  await verifyPassword(await dummyHashPromise, password);
}
