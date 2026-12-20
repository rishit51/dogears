import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/http';
import { ThemeProvider } from '../../theme/ThemeProvider';
import { SignInView } from './SignInView';

function renderSignIn(props: Parameters<typeof SignInView>[0] = {}) {
  return render(
    <ThemeProvider>
      <SignInView {...props} />
    </ThemeProvider>,
  );
}

describe('SignInView', () => {
  it('renders approved brand elements, form fields, and host-admin notice without demo content', () => {
    renderSignIn();

    expect(screen.getByText(/DOGEAR/)).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: /happy reading!/i }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/email/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/^password$/i)).toHaveAttribute('type', 'password');
    expect(
      screen.getByRole('button', { name: /show password/i }),
    ).toHaveAttribute('aria-pressed', 'false');
    expect(
      screen.getByRole('button', { name: /^sign in$/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/managed by your host administrator/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/demo/i)).not.toBeInTheDocument();
  });

  it('toggles password visibility accessibly', async () => {
    const user = userEvent.setup();
    renderSignIn();

    const passwordInput = screen.getByLabelText(/^password$/i);
    const toggleBtn = screen.getByRole('button', { name: /show password/i });

    expect(passwordInput).toHaveAttribute('type', 'password');
    await user.click(toggleBtn);

    expect(passwordInput).toHaveAttribute('type', 'text');
    expect(
      screen.getByRole('button', { name: /hide password/i }),
    ).toHaveAttribute('aria-pressed', 'true');
  });

  it('validates empty and invalid inputs inline without calling onSignIn', async () => {
    const user = userEvent.setup();
    const onSignIn = vi.fn().mockResolvedValue(undefined);
    renderSignIn({ onSignIn });

    await user.click(screen.getByRole('button', { name: /^sign in$/i }));
    expect(screen.getByText(/enter your email address\./i)).toBeInTheDocument();
    expect(screen.getByText(/enter your password\./i)).toBeInTheDocument();
    expect(screen.getByLabelText(/email/i)).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText(/^password$/i)).toHaveAttribute('aria-invalid', 'true');
    expect(onSignIn).not.toHaveBeenCalled();

    const emailInput = screen.getByLabelText(/email/i);
    await user.type(emailInput, 'not-an-email');
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));
    expect(screen.getByText(/enter a valid email address\./i)).toBeInTheDocument();
    expect(emailInput).toHaveValue('not-an-email');
    expect(onSignIn).not.toHaveBeenCalled();
  });

  it('disables repeat submissions while pending and calls onSuccess when resolved', async () => {
    const user = userEvent.setup();
    let resolveSignIn!: () => void;
    const onSignIn = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSignIn = resolve;
        }),
    );
    const onSuccess = vi.fn();

    renderSignIn({ onSignIn, onSuccess });

    await user.type(screen.getByLabelText(/email/i), '  reader@example.com  ');
    await user.type(screen.getByLabelText(/^password$/i), 'correct-horse-battery-staple');

    const submitBtn = screen.getByRole('button', { name: /^sign in$/i });
    await user.click(submitBtn);

    const pendingBtn = screen.getByRole('button', { name: /signing in/i });
    expect(pendingBtn).toBeDisabled();
    expect(pendingBtn).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByLabelText(/email/i)).toBeDisabled();

    await user.click(pendingBtn);
    expect(onSignIn).toHaveBeenCalledTimes(1);
    expect(onSignIn).toHaveBeenCalledWith({
      email: 'reader@example.com',
      password: 'correct-horse-battery-staple',
    });

    resolveSignIn();
    await waitFor(() => {
      expect(onSuccess).toHaveBeenCalledTimes(1);
    });
  });

  it('shows inline error and preserves email when sign-in fails', async () => {
    const user = userEvent.setup();
    const onSignIn = vi
      .fn()
      .mockRejectedValue(
        new ApiError({ status: 401, message: 'Invalid email or password.' }),
      );

    renderSignIn({ onSignIn });

    const emailInput = screen.getByLabelText(/email/i);
    await user.type(emailInput, 'reader@example.com');
    await user.type(screen.getByLabelText(/^password$/i), 'wrong-password-12345');
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Invalid email or password.');
    expect(emailInput).toHaveValue('reader@example.com');
    expect(screen.getByRole('button', { name: /^sign in$/i })).toBeEnabled();
  });

  it('posts real credentials to /api/v1/auth/login when using default handler', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ token: 'test-token' }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: 'invalid_credentials',
              message: 'Invalid email or password.',
              request_id: 'req-123',
            },
          }),
          {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
      );

    renderSignIn();

    await user.type(screen.getByLabelText(/email/i), 'reader@example.com');
    await user.type(screen.getByLabelText(/^password$/i), 'long-enough-password');
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenNthCalledWith(
        2,
        '/api/v1/auth/login',
        expect.objectContaining({
          method: 'POST',
          credentials: 'include',
        }),
      );
    });
    const loginHeaders = fetchSpy.mock.calls[1]?.[1]?.headers as Headers;
    expect(loginHeaders.get('X-CSRF-Token')).toBe('test-token');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Invalid email or password.',
    );

    fetchSpy.mockRestore();
  });

  it('displays an optional status notice banner and prefilled email', () => {
    renderSignIn({
      initialEmail: 'saved@example.com',
      notice: 'Your session expired. Sign in to continue.',
    });

    expect(screen.getByLabelText(/email/i)).toHaveValue('saved@example.com');
    expect(screen.getByRole('status')).toHaveTextContent(
      'Your session expired. Sign in to continue.',
    );
  });
});
