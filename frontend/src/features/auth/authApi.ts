import {
  apiRequest,
  syncCsrfAfterAuthChange,
  type SignInCredentials,
} from '../../lib/http';

export interface UserAccount {
  id: string;
  email: string;
  display_name: string;
  analytics_enabled: boolean;
}

export interface AuthSession {
  id: string;
  user_agent: string | null;
  created_at: string;
  last_active_at: string;
  expires_at: string;
  current: boolean;
}

export interface PaginatedSessions {
  items: AuthSession[];
  next_cursor: string | null;
}

export interface ChangePasswordInput {
  currentPassword: string;
  newPassword: string;
}

function isUserAccount(value: unknown): value is UserAccount {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    typeof record.email === 'string' &&
    typeof record.display_name === 'string' &&
    typeof record.analytics_enabled === 'boolean'
  );
}

/** Fetch the currently authenticated user account via GET /api/v1/me. */
export async function fetchCurrentUser(options?: {
  skipUnauthorizedHandler?: boolean;
}): Promise<UserAccount> {
  const response = await apiRequest('/api/v1/me', {
    method: 'GET',
    skipUnauthorizedHandler: options?.skipUnauthorizedHandler,
  });
  return (await response.json()) as UserAccount;
}

/** Authenticate via POST /api/v1/auth/login and refresh the CSRF token. */
export async function signInAccount(
  credentials: SignInCredentials,
): Promise<UserAccount> {
  const response = await apiRequest('/api/v1/auth/login', {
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

  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const payload: unknown = await response.json();
    if (isUserAccount(payload)) {
      return payload;
    }
  }

  return fetchCurrentUser({ skipUnauthorizedHandler: true });
}

/** End only the current browser session via POST /api/v1/auth/logout. */
export async function signOutAccount(): Promise<void> {
  await apiRequest('/api/v1/auth/logout', {
    method: 'POST',
    skipUnauthorizedHandler: true,
  });
  await syncCsrfAfterAuthChange();
}

/** End all active sessions for the account via POST /api/v1/auth/logout-all. */
export async function signOutAllAccounts(): Promise<void> {
  await apiRequest('/api/v1/auth/logout-all', {
    method: 'POST',
    skipUnauthorizedHandler: true,
  });
  await syncCsrfAfterAuthChange();
}

/** Update the account analytics preference via PATCH /api/v1/me. */
export async function updateAnalyticsPreference(
  analyticsEnabled: boolean,
): Promise<UserAccount> {
  const response = await apiRequest('/api/v1/me', {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ analytics_enabled: analyticsEnabled }),
  });
  return (await response.json()) as UserAccount;
}

/** Change the current user's password via POST /api/v1/me/password. */
export async function changeAccountPassword({
  currentPassword,
  newPassword,
}: ChangePasswordInput): Promise<void> {
  await apiRequest('/api/v1/me/password', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      current_password: currentPassword,
      new_password: newPassword,
    }),
  });
  await syncCsrfAfterAuthChange();
}

/** Permanently delete the account's reading session history via DELETE /api/v1/me/history. */
export async function deleteReadingHistory(): Promise<void> {
  await apiRequest('/api/v1/me/history', {
    method: 'DELETE',
  });
}

/** List active authenticated sessions via GET /api/v1/sessions. */
export async function listActiveSessions(
  cursor?: string | null,
): Promise<PaginatedSessions> {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
  const response = await apiRequest(`/api/v1/sessions${query}`, {
    method: 'GET',
  });
  return (await response.json()) as PaginatedSessions;
}

/** Revoke an active session immediately via DELETE /api/v1/sessions/{id}. */
export async function revokeSessionById(sessionId: string): Promise<void> {
  await apiRequest(`/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  });
}
