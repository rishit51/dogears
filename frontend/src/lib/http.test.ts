import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  apiRequest,
  clearCsrfToken,
  refreshCsrfToken,
  setUnauthorizedHandler,
} from './http';

describe('http client & CSRF handling', () => {
  afterEach(() => {
    clearCsrfToken();
    setUnauthorizedHandler(null);
    vi.restoreAllMocks();
  });

  it('caches CSRF token across unsafe requests and refreshes on demand', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ token: 'csrf-1' }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ token: 'csrf-2' }))
      .mockResolvedValueOnce(Response.json({ ok: true }));

    await apiRequest('/api/v1/me', {
      method: 'PATCH',
      body: JSON.stringify({ analytics_enabled: false }),
    });
    await apiRequest('/api/v1/me/password', {
      method: 'POST',
      body: JSON.stringify({}),
    });

    expect(fetchSpy).toHaveBeenNthCalledWith(1, '/api/v1/auth/csrf', {
      method: 'GET',
      credentials: 'include',
    });
    expect(
      (fetchSpy.mock.calls[1]?.[1]?.headers as Headers).get('X-CSRF-Token'),
    ).toBe('csrf-1');
    expect(
      (fetchSpy.mock.calls[2]?.[1]?.headers as Headers).get('X-CSRF-Token'),
    ).toBe('csrf-1');

    await refreshCsrfToken();
    await apiRequest('/api/v1/me', {
      method: 'PATCH',
      body: JSON.stringify({ analytics_enabled: true }),
    });

    expect(
      (fetchSpy.mock.calls[4]?.[1]?.headers as Headers).get('X-CSRF-Token'),
    ).toBe('csrf-2');
  });

  it('parses {error: {code, message}} and Retry-After on 429', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: 'rate_limited',
            message: 'Too many login attempts.',
            request_id: 'req-429',
          },
        }),
        {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': '45',
          },
        },
      ),
    );

    let caught: unknown;
    try {
      await apiRequest('/api/v1/me', { method: 'GET' });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ApiError);
    expect(caught).toMatchObject({
      status: 429,
      code: 'rate_limited',
      retryAfterSeconds: 45,
      message: 'Too many login attempts.',
    });
  });

  it('triggers unauthorized handler and clears CSRF cache on 401', async () => {
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ token: 'csrf-stale' }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: 'unauthorized', message: 'Session revoked.' },
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(Response.json({ token: 'csrf-fresh' }))
      .mockResolvedValueOnce(Response.json({ ok: true }));

    await expect(
      apiRequest('/api/v1/sessions/abc', { method: 'DELETE' }),
    ).rejects.toThrow('Session revoked.');

    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    await apiRequest('/api/v1/me', {
      method: 'PATCH',
      body: JSON.stringify({ analytics_enabled: true }),
    });
    expect(
      (fetchSpy.mock.calls[3]?.[1]?.headers as Headers).get('X-CSRF-Token'),
    ).toBe('csrf-fresh');
  });
});
