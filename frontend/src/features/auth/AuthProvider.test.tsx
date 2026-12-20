import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { clearCsrfToken } from '../../lib/http';

const ACCOUNT = {
  id: 'user-1',
  email: 'reader@example.com',
  display_name: 'Rishit',
  analytics_enabled: true,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('AuthProvider session restoration & intended path return', () => {
  afterEach(() => {
    clearCsrfToken();
    vi.restoreAllMocks();
  });

  it('restores an active session on startup and navigates across primary views', async () => {
    const user = userEvent.setup();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/api/v1/me') {
        return jsonResponse(ACCOUNT);
      }
      if (url.startsWith('/api/v1/sessions')) {
        return jsonResponse({ items: [], next_cursor: null });
      }
      if (url.startsWith('/api/v1/books') || url.startsWith('/api/v1/folders')) {
        return jsonResponse({ items: [], next_cursor: null });
      }
      return jsonResponse({ error: { message: 'Unexpected call' } }, 500);
    });

    render(<App />);

    expect(
      await screen.findByRole('heading', { name: /happy reading!/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /account settings/i }),
    ).toHaveTextContent('R');

    await user.click(screen.getByRole('link', { name: /^library$/i }));
    expect(
      screen.getByRole('heading', { name: /my library/i }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/library');

    await user.click(screen.getByRole('link', { name: /^trash$/i }));
    expect(screen.getByRole('heading', { name: /trash/i })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/trash');
  });

  it('preserves intended path across unauthenticated sign-in and returns there after login', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/settings');

    let signedIn = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/me' && method === 'GET') {
        return signedIn
          ? jsonResponse(ACCOUNT)
          : jsonResponse({ error: { message: 'Authentication required' } }, 401);
      }
      if (url === '/api/v1/auth/csrf') {
        return jsonResponse({ token: signedIn ? 'csrf-after' : 'csrf-before' });
      }
      if (url === '/api/v1/auth/login' && method === 'POST') {
        signedIn = true;
        return jsonResponse(ACCOUNT);
      }
      if (url.startsWith('/api/v1/sessions')) {
        return jsonResponse({ items: [], next_cursor: null });
      }
      if (url.startsWith('/api/v1/books') || url.startsWith('/api/v1/folders')) {
        return jsonResponse({ items: [], next_cursor: null });
      }
      return jsonResponse({ error: { message: 'Unexpected call' } }, 500);
    });

    render(<App />);

    expect(
      await screen.findByRole('heading', { name: /^sign in$/i }),
    ).toBeInTheDocument();

    await user.type(screen.getByLabelText(/email/i), 'reader@example.com');
    await user.type(screen.getByLabelText(/^password$/i), 'very-long-passphrase');
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    expect(
      await screen.findByRole('heading', { name: /^settings$/i }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/settings');
  });

  it('returns to sign-in with notice when a protected request fails with 401 and restores intended path on re-login', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/library');

    let sessionValid = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/v1/me' && method === 'GET') {
        return sessionValid
          ? jsonResponse(ACCOUNT)
          : jsonResponse({ error: { message: 'Session revoked' } }, 401);
      }
      if (url === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-token' });
      }
      if (url.startsWith('/api/v1/sessions')) {
        return sessionValid
          ? jsonResponse({ items: [], next_cursor: null })
          : jsonResponse({ error: { message: 'Session revoked' } }, 401);
      }
      if (url.startsWith('/api/v1/books') || url.startsWith('/api/v1/folders')) {
        return sessionValid
          ? jsonResponse({ items: [], next_cursor: null })
          : jsonResponse({ error: { message: 'Session revoked' } }, 401);
      }
      if (url === '/api/v1/auth/login' && method === 'POST') {
        sessionValid = true;
        return jsonResponse(ACCOUNT);
      }
      return jsonResponse({ error: { message: 'Unexpected call' } }, 500);
    });

    render(<App />);

    expect(
      await screen.findByRole('heading', { name: /my library/i }),
    ).toBeInTheDocument();
    expect(await screen.findByText(/no books here yet\./i)).toBeInTheDocument();

    // Navigate to settings while backend revokes session
    sessionValid = false;
    await user.click(
      screen.getByRole('button', { name: /account settings/i }),
    );

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(
        /your session ended or expired/i,
      );
    });

    await user.type(screen.getByLabelText(/email/i), 'reader@example.com');
    await user.type(screen.getByLabelText(/^password$/i), 'very-long-passphrase');
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    expect(
      await screen.findByRole('heading', { name: /^settings$/i }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe('/settings');
  });
});
