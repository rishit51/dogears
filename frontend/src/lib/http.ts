export interface ApiErrorOptions {
  status: number;
  message: string;
  code?: string;
  retryAfterSeconds?: number;
  details?: Record<string, unknown>;
}

/** Normalized HTTP/API error that omits request credentials or private content. */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryAfterSeconds?: number;
  readonly details?: Record<string, unknown>;

  constructor({
    status,
    message,
    code,
    retryAfterSeconds,
    details,
  }: ApiErrorOptions) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.details = details;
  }
}

export interface SignInCredentials {
  email: string;
  password: string;
}

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

let cachedCsrfToken: string | null = null;
let pendingCsrfRequest: Promise<string> | null = null;
let unauthorizedHandler: (() => void) | null = null;

/** Register a callback invoked when a protected request fails with 401. */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

/** Clear any cached CSRF token (for example after auth state transitions). */
export function clearCsrfToken(): void {
  cachedCsrfToken = null;
  pendingCsrfRequest = null;
}

/** Fetch a fresh CSRF token bound to the browser cookie from /api/v1/auth/csrf. */
export async function refreshCsrfToken(): Promise<string> {
  clearCsrfToken();
  return getCsrfToken();
}

/** Return the cached CSRF token or fetch one if none is cached. */
export async function getCsrfToken(): Promise<string> {
  if (cachedCsrfToken) {
    return cachedCsrfToken;
  }
  if (pendingCsrfRequest) {
    return pendingCsrfRequest;
  }

  pendingCsrfRequest = (async () => {
    const response = await fetch('/api/v1/auth/csrf', {
      method: 'GET',
      credentials: 'include',
    });

    if (!response.ok) {
      throw await buildApiError(response);
    }

    const payload = (await response.json()) as { token?: unknown };
    if (typeof payload.token !== 'string' || !payload.token) {
      throw new ApiError({
        status: 503,
        code: 'csrf_unavailable',
        message: 'Unable to initialize request security token. Please retry.',
      });
    }

    cachedCsrfToken = payload.token;
    return payload.token;
  })();

  try {
    return await pendingCsrfRequest;
  } finally {
    pendingCsrfRequest = null;
  }
}

export interface ApiRequestOptions extends RequestInit {
  /** Skip triggering the global unauthorized handler on 401 (e.g. login or initial /me probe). */
  skipUnauthorizedHandler?: boolean;
  /** Skip automatic CSRF header injection (default false for unsafe methods). */
  skipCsrf?: boolean;
}

/** Send a credentials-included API request with automatic CSRF protection for unsafe methods. */
export async function apiRequest(
  path: string,
  options: ApiRequestOptions = {},
): Promise<Response> {
  const {
    skipUnauthorizedHandler = false,
    skipCsrf = false,
    headers: rawHeaders,
    method: rawMethod,
    ...restInit
  } = options;

  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const method = (rawMethod ?? 'GET').toUpperCase();
  const headers = new Headers(rawHeaders);

  if (UNSAFE_METHODS.has(method) && !skipCsrf) {
    const token = await getCsrfToken();
    headers.set('X-CSRF-Token', token);
  }

  const response = await fetch(normalizedPath, {
    credentials: 'include',
    method,
    headers,
    ...restInit,
  });

  if (!response.ok) {
    throw await buildApiError(response, {
      method,
      skipUnauthorizedHandler,
      skipCsrf,
    });
  }

  return response;
}

/** Map raw status + parsed JSON body into an ApiError and handle 401/403 side effects. */
export function buildApiErrorFromPayload({
  status,
  body,
  retryAfterHeader = null,
  method = 'GET',
  skipUnauthorizedHandler = false,
  skipCsrf = false,
}: {
  status: number;
  body: unknown;
  retryAfterHeader?: string | null;
  method?: string;
  skipUnauthorizedHandler?: boolean;
  skipCsrf?: boolean;
}): ApiError {
  let detailMessage = '';
  let code: string | undefined;
  let details: Record<string, unknown> | undefined;
  const retryAfterSeconds = parseRetryAfter(retryAfterHeader);

  if (body && typeof body === 'object') {
    const record = body as {
      error?: Record<string, unknown> & { code?: unknown; message?: unknown };
      detail?: unknown;
      message?: unknown;
      code?: unknown;
    };
    if (record.error && typeof record.error === 'object') {
      details = record.error;
      if (typeof record.error.message === 'string') {
        detailMessage = record.error.message;
      }
      if (typeof record.error.code === 'string') {
        code = record.error.code;
      }
    }
    if (!detailMessage && typeof record.detail === 'string') {
      detailMessage = record.detail;
    } else if (!detailMessage && typeof record.message === 'string') {
      detailMessage = record.message;
    }
    if (!code && typeof record.code === 'string') {
      code = record.code;
    }
  }

  const error = new ApiError({
    status,
    code,
    retryAfterSeconds,
    details,
    message: detailMessage || mapStatusToMessage(status, retryAfterSeconds),
  });

  if (status === 403 && UNSAFE_METHODS.has(method.toUpperCase()) && !skipCsrf) {
    clearCsrfToken();
  }
  if (status === 401 && !skipUnauthorizedHandler) {
    clearCsrfToken();
    unauthorizedHandler?.();
  }

  return error;
}

async function buildApiError(
  response: Response,
  options: {
    method?: string;
    skipUnauthorizedHandler?: boolean;
    skipCsrf?: boolean;
  } = {},
): Promise<ApiError> {
  let parsedBody: unknown = null;
  try {
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      parsedBody = await response.json();
    }
  } catch {
    // Ignore malformed error payloads and fall back to status-based messaging.
  }

  return buildApiErrorFromPayload({
    status: response.status,
    body: parsedBody,
    retryAfterHeader: response.headers.get('retry-after'),
    ...options,
  });
}

function parseRetryAfter(headerValue: string | null): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const seconds = Number(headerValue.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.ceil(seconds);
  }
  return undefined;
}

function mapStatusToMessage(
  status: number,
  retryAfterSeconds?: number,
): string {
  switch (status) {
    case 400:
    case 401:
      return 'Invalid email or password.';
    case 403:
      return 'Security verification failed. Refresh or retry your request.';
    case 422:
      return 'Please check your input and try again.';
    case 429:
      return retryAfterSeconds
        ? `Too many attempts. Wait ${retryAfterSeconds} seconds and try again.`
        : 'Too many attempts. Wait a moment and try again.';
    case 404:
    case 502:
    case 503:
    case 504:
      return 'Service is unavailable right now. Please try again shortly.';
    default:
      return 'Request could not be completed right now. Please try again.';
  }
}

/** Clear and best-effort refresh CSRF token after authentication transitions. */
export async function syncCsrfAfterAuthChange(): Promise<void> {
  clearCsrfToken();
  try {
    await refreshCsrfToken();
  } catch {
    clearCsrfToken();
  }
}

/**
 * Default sign-in request against /api/v1/auth/csrf and /api/v1/auth/login.
 */
export async function defaultSignIn(
  credentials: SignInCredentials,
): Promise<void> {
  await apiRequest('/api/v1/auth/login', {
    method: 'POST',
    skipUnauthorizedHandler: true,
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      email: credentials.email,
      password: credentials.password,
    }),
  });
  await syncCsrfAfterAuthChange();
}
