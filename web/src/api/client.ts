/**
 * Every call to the API goes through here.
 *
 * - The access token lives only in memory (a variable), never in localStorage,
 *   so a script injected into the page can't read it from storage.
 * - The refresh token is an httpOnly cookie that the browser sends by itself.
 * - When the API says TOKEN_EXPIRED, we refresh once and retry the request.
 */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Array<{ field: string; message: string }>,
  ) {
    super(message);
  }
}

let accessToken: string | null = null;

export function setAccessToken(token: string | null) {
  accessToken = token;
}

export function getAccessToken() {
  return accessToken;
}

let refreshing: Promise<boolean> | null = null;

/**
 * Gets a new access token using the refresh cookie.
 *
 * Only ONE refresh runs at a time. If three requests expire together, they
 * all wait for the same refresh. Three separate refreshes would send the same
 * refresh token three times, and the server's theft detection (a reused
 * refresh token) would log the user out.
 */
export function refreshSession(): Promise<boolean> {
  refreshing ??= (async () => {
    try {
      const res = await fetch('/api/v1/auth/refresh', { method: 'POST', credentials: 'same-origin' });
      if (!res.ok) {
        accessToken = null;
        return false;
      }
      accessToken = ((await res.json()) as { accessToken: string }).accessToken;
      return true;
    } catch {
      return false;
    }
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

async function toApiError(res: Response): Promise<ApiError> {
  try {
    const body = (await res.json()) as { error?: { code: string; message: string; details?: ApiError['details'] } };
    if (body.error) return new ApiError(res.status, body.error.code, body.error.message, body.error.details);
  } catch {
    // not JSON
  }
  // No JSON error body means our API didn't answer at all: a proxy in front
  // of it (Vite in development, a load balancer in production) did.
  if (res.status === 502 || res.status === 503 || res.status === 504) {
    return new ApiError(res.status, 'SERVER_UNREACHABLE', "Can't reach the server. Please try again in a moment.");
  }
  return new ApiError(res.status, 'HTTP_ERROR', `Request failed (${res.status}).`);
}

type Options = Omit<RequestInit, 'body'> & { json?: unknown; body?: BodyInit };

/** Low-level call: returns the raw Response (needed for streaming). Throws ApiError if not OK. */
export async function apiFetch(path: string, options: Options = {}, retried = false): Promise<Response> {
  const headers = new Headers(options.headers);
  if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`);
  let body = options.body;
  if (options.json !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(options.json);
  }

  const res = await fetch(`/api/v1${path}`, { ...options, headers, body, credentials: 'same-origin' });

  if (res.status === 401 && !retried) {
    const error = await toApiError(res.clone());
    if (error.code === 'TOKEN_EXPIRED' && (await refreshSession())) {
      return apiFetch(path, options, true);
    }
    throw error;
  }
  if (!res.ok) throw await toApiError(res);
  return res;
}

/** Normal JSON call. */
export async function api<T>(path: string, options: Options = {}): Promise<T> {
  const res = await apiFetch(path, options);
  return (res.status === 204 ? undefined : await res.json()) as T;
}
