import { describe, expect, it } from 'vitest';
import { describeError } from '../src/lib/errors.js';

/** A connect error the way Node builds one for one address. */
function refused(address: string): Error {
  return Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: 'ECONNREFUSED' });
}

describe('describeError', () => {
  it('reads the reasons inside a connect error that has an empty message', () => {
    // What Node throws when localhost has two addresses (macOS) and both refuse:
    // one AggregateError, message "", the real errors inside.
    const both = Object.assign(new AggregateError([refused('::1:5672'), refused('127.0.0.1:5672')], ''), {
      code: 'ECONNREFUSED',
    });
    expect(both.message).toBe('');
    expect(describeError(both)).toBe('connect ECONNREFUSED ::1:5672; connect ECONNREFUSED 127.0.0.1:5672');
  });

  it('uses the message when there is one, then the code, then the name', () => {
    expect(describeError(new Error('Bucket not found'))).toBe('Bucket not found');
    expect(describeError(Object.assign(new Error(''), { code: 'ETIMEDOUT' }))).toBe('ETIMEDOUT');
    expect(describeError(new TypeError(''))).toBe('TypeError');
    expect(describeError('plain text')).toBe('plain text');
  });
});
