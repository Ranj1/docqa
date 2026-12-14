/**
 * An error we expect and want to show to the client, with an HTTP status.
 * Anything that is NOT an AppError is treated as a bug: the client gets a
 * plain 500 and the details go to the logs only.
 */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const badRequest = (message: string, details?: unknown) =>
  new AppError(400, 'BAD_REQUEST', message, details);
export const unauthorized = (message = 'You need to log in.') => new AppError(401, 'UNAUTHORIZED', message);
export const forbidden = (message = 'You are not allowed to do this.') => new AppError(403, 'FORBIDDEN', message);
export const notFound = (message = 'Not found.') => new AppError(404, 'NOT_FOUND', message);
export const conflict = (message: string) => new AppError(409, 'CONFLICT', message);

/** Postgres error code for a UNIQUE constraint violation. */
export const PG_UNIQUE_VIOLATION = '23505';

export function isPgError(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code: unknown }).code === code;
}

/**
 * A readable one-line description of anything that was thrown, for logs and
 * for error columns (outbox.last_error, job_runs.error).
 *
 * Don't use err.message for that: when `localhost` has two addresses (IPv6
 * ::1 and IPv4 127.0.0.1, as on macOS), a failed connect tries both and
 * throws ONE AggregateError whose message is EMPTY. The real reasons are
 * inside it, one per address.
 */
export function describeError(err: unknown): string {
  if (err instanceof AggregateError && !err.message && err.errors.length > 0) {
    return [...new Set(err.errors.map(describeError))].join('; ');
  }
  if (err instanceof Error) {
    return err.message || (err as NodeJS.ErrnoException).code || err.name;
  }
  return String(err);
}
