import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { AuthProvider } from '../auth/AuthProvider';
import { SettingsView } from './SettingsView';
import { clearCsrfToken } from '../../lib/http';
import { ThemeProvider } from '../../theme/ThemeProvider';

const BASE_USER = {
  id: 'user-1',
  email: 'reader@example.com',
  display_name: 'Rishit',
  analytics_enabled: true,
};

const SESSIONS_PAGE_1 = {
  items: [
    {
      id: 'sess-current',
      user_agent: 'Firefox on Linux',
      created_at: '2026-12-18T10:00:00Z',
      last_active_at: '2026-12-19T10:00:00Z',
      expires_at: '2027-01-18T10:00:00Z',
      current: true,
    },
    {
      id: 'sess-phone',
      user_agent: 'Safari on iPhone',
      created_at: '2026-12-17T08:00:00Z',
      last_active_at: '2026-12-18T21:00:00Z',
      expires_at: '2027-01-17T08:00:00Z',
      current: false,
    },
  ],
  next_cursor: null,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('SettingsView', () => {
  afterEach(() => {
    clearCsrfToken();
    vi.restoreAllMocks();
  });

  it('toggles analytics opt-out, shows history deletion by default, changes password with 15-char enforcement, and revokes remote device', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/settings');

    let currentUser = { ...BASE_USER };
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';

        if (url === '/api/v1/auth/csrf') {
          return jsonResponse({ token: 'csrf-settings' });
        }
        if (url === '/api/v1/me' && method === 'GET') {
          return jsonResponse(currentUser);
        }
        if (url === '/api/v1/me' && method === 'PATCH') {
          const payload = JSON.parse(String(init?.body)) as {
            analytics_enabled: boolean;
          };
          currentUser = {
            ...currentUser,
            analytics_enabled: payload.analytics_enabled,
          };
          return jsonResponse(currentUser);
        }
        if (url === '/api/v1/me/password' && method === 'POST') {
          return new Response(null, { status: 204 });
        }
        if (url === '/api/v1/sessions' && method === 'GET') {
          return jsonResponse(SESSIONS_PAGE_1);
        }
        if (url === '/api/v1/sessions/sess-phone' && method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        return jsonResponse({ error: { message: 'Unexpected call' } }, 500);
      });

    render(<App />);

    expect(
      await screen.findByRole('heading', { name: /^settings$/i }),
    ).toBeInTheDocument();
    expect(await screen.findByText('Firefox on Linux')).toBeInTheDocument();
    expect(screen.getByText('Current device')).toBeInTheDocument();
    expect(screen.getByText('Safari on iPhone')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /delete reading history/i }),
    ).toBeInTheDocument();

    // 1. Toggle analytics opt-out
    const analyticsSwitch = screen.getByRole('switch', {
      name: /record reading activity sessions/i,
    });
    expect(analyticsSwitch).toBeChecked();
    await user.click(analyticsSwitch);
    await waitFor(() => {
      expect(analyticsSwitch).not.toBeChecked();
    });
    expect(
      screen.getByText(/progress sync remains active/i),
    ).toBeInTheDocument();

    // 2. Password change enforces 15-character minimum and confirmation match
    await user.type(screen.getByLabelText(/^current password$/i), 'old-passphrase-123');
    await user.type(screen.getByLabelText(/^new password$/i), 'too-short');
    await user.type(screen.getByLabelText(/^confirm new password$/i), 'mismatch');
    await user.click(screen.getByRole('button', { name: /update password/i }));

    expect(
      screen.getByText(/must be at least 15 characters/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/do not match/i)).toBeInTheDocument();

    const newPwInput = screen.getByLabelText(/^new password$/i);
    const confirmPwInput = screen.getByLabelText(/^confirm new password$/i);
    await user.clear(newPwInput);
    await user.clear(confirmPwInput);
    await user.type(newPwInput, 'correct-horse-battery-staple');
    await user.type(confirmPwInput, 'correct-horse-battery-staple');
    await user.click(screen.getByRole('button', { name: /update password/i }));

    expect(await screen.findByText(/password updated\./i)).toBeInTheDocument();
    expect(screen.getByLabelText(/^current password$/i)).toHaveValue('');

    const requests = fetchSpy.mock.calls.map(([url]) => String(url));
    const change = requests.indexOf('/api/v1/me/password');
    expect(change).toBeGreaterThan(-1);
    expect(requests.slice(change + 1)).toContain('/api/v1/auth/csrf');
    expect(requests.slice(change + 1)).toContain('/api/v1/sessions');

    // 3. Revoke remote session with scope confirmation
    await user.click(
      screen.getByRole('button', { name: /revoke session for safari on iphone/i }),
    );
    const revokeDialog = screen.getByRole('dialog');
    expect(revokeDialog).toHaveTextContent(/safari on iphone/i);
    await user.click(
      within(revokeDialog).getByRole('button', { name: /revoke session/i }),
    );

    await waitFor(() => {
      expect(screen.queryByText('Safari on iPhone')).not.toBeInTheDocument();
    });
    expect(screen.getByText(/device session revoked\./i)).toBeInTheDocument();

    // Verify CSRF header was sent on unsafe requests
    const unsafeHeaders = fetchSpy.mock.calls
      .filter(([, init]) => init?.method && init.method !== 'GET')
      .map(([, init]) => (init?.headers as Headers).get('X-CSRF-Token'));
    expect(unsafeHeaders.length).toBeGreaterThanOrEqual(3);
    expect(unsafeHeaders.every((token) => token === 'csrf-settings')).toBe(true);
  });

  it('supports reading history deletion when enableHistoryDeletion is enabled for M10', async () => {
    const user = userEvent.setup();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-history' });
      }
      if (url === '/api/v1/me' && method === 'GET') {
        return jsonResponse(BASE_USER);
      }
      if (url.startsWith('/api/v1/sessions')) {
        return jsonResponse({ items: [], next_cursor: null });
      }
      if (url === '/api/v1/me/history' && method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return jsonResponse({ error: { message: 'Unexpected call' } }, 500);
    });

    render(
      <ThemeProvider>
        <AuthProvider>
          <SettingsView enableHistoryDeletion />
        </AuthProvider>
      </ThemeProvider>,
    );

    await user.click(
      await screen.findByRole('button', { name: /delete reading history/i }),
    );
    const historyDialog = screen.getByRole('dialog');
    expect(historyDialog).toHaveTextContent(/books, resume positions, highlights/i);
    await user.click(
      within(historyDialog).getByRole('button', { name: /delete reading history/i }),
    );

    expect(
      await screen.findByText(/reading session history deleted\./i),
    ).toBeInTheDocument();
  });

  it('signs out everywhere after scope confirmation and returns to root sign-in', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/settings');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-logout-all' });
      }
      if (url === '/api/v1/me' && method === 'GET') {
        return jsonResponse(BASE_USER);
      }
      if (url.startsWith('/api/v1/sessions')) {
        return jsonResponse({ items: [], next_cursor: null });
      }
      if (url === '/api/v1/auth/logout-all' && method === 'POST') {
        return new Response(null, { status: 204 });
      }
      return jsonResponse({ error: { message: 'Unexpected call' } }, 500);
    });

    render(<App />);

    expect(
      await screen.findByRole('heading', { name: /^settings$/i }),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: /sign out everywhere/i }),
    );
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(BASE_USER.email);
    await user.click(
      within(dialog).getByRole('button', { name: /sign out everywhere/i }),
    );

    expect(
      await screen.findByRole('heading', { name: /^sign in$/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(
      /signed out of all devices\./i,
    );
    expect(window.location.pathname).toBe('/');
  });
});
