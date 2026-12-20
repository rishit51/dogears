import { useId, useState, type FormEvent } from 'react';
import catIllustration from '../../assets/dogear-cat.png';
import { ApiError, defaultSignIn, type SignInCredentials } from '../../lib/http';
import { Button } from '../../components/ui/Button';
import { PasswordField } from '../../components/ui/PasswordField';
import { TextField } from '../../components/ui/TextField';
import { ThemeToggle } from '../../components/ui/ThemeToggle';
import { Wordmark } from '../../components/ui/Wordmark';
import './SignInView.css';

export interface SignInViewProps {
  /** Optional sign-in handler; defaults to the real /api/v1/auth/login request. */
  onSignIn?: (credentials: SignInCredentials) => Promise<void>;
  /** Optional callback invoked after sign-in succeeds. */
  onSuccess?: () => void;
  /** Optional initial email to prefill (e.g. after session expiration). */
  initialEmail?: string;
  /** Optional status notice shown above the form (e.g. session expired). */
  notice?: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Reusable, responsive sign-in view using the approved Dogear illustration
 * and visual tokens. Supports accessible light/dark modes with no demo data.
 */
export function SignInView({
  onSignIn = defaultSignIn,
  onSuccess,
  initialEmail = '',
  notice,
}: SignInViewProps) {
  const headingId = useId();
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState('');
  const [emailError, setEmailError] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [formError, setFormError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting) {
      return;
    }

    const trimmedEmail = email.trim();
    let nextEmailError = '';
    let nextPasswordError = '';

    if (!trimmedEmail) {
      nextEmailError = 'Enter your email address.';
    } else if (!EMAIL_PATTERN.test(trimmedEmail)) {
      nextEmailError = 'Enter a valid email address.';
    }

    if (!password) {
      nextPasswordError = 'Enter your password.';
    }

    setEmailError(nextEmailError);
    setPasswordError(nextPasswordError);
    setFormError('');

    if (nextEmailError || nextPasswordError) {
      return;
    }

    setIsSubmitting(true);
    try {
      await onSignIn({ email: trimmedEmail, password });
      onSuccess?.();
    } catch (error) {
      // Preserve typed email on failure; surface a clear accessible message.
      if (error instanceof ApiError) {
        setFormError(error.message);
      } else if (error instanceof Error && error.message) {
        setFormError(
          error.message === 'Failed to fetch'
            ? 'Unable to reach the server. Check your connection and try again.'
            : error.message,
        );
      } else {
        setFormError('Unable to sign in right now. Please try again.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="dogear-shell">
      <header className="dogear-card dogear-card--neutral dogear-signin-header">
        <Wordmark />
        <div className="dogear-signin-header__actions">
          <ThemeToggle />
        </div>
      </header>

      <main className="dogear-signin-main" aria-labelledby={headingId}>
        <section className="dogear-card dogear-signin-banner" aria-label="Dogear welcome">
          <div className="dogear-signin-banner__copy">
            <p className="dogear-tag">Personal library</p>
            <h1
              id={headingId}
              className="dogear-signin-banner__headline"
              aria-label="Happy reading!"
            >
              HAPPY <br />
              READING<span className="dogear-signin-banner__bang">!</span>
            </h1>
            <p className="dogear-signin-banner__lead">
              Your private shelves, highlights, and reading place across devices.
            </p>
          </div>
          <div className="dogear-signin-banner__art">
            <img
              src={catIllustration}
              alt=""
              aria-hidden="true"
              className="dogear-signin-banner__img"
            />
          </div>
        </section>

        <section
          className="dogear-card dogear-card--neutral dogear-signin-panel"
          aria-label="Sign in"
        >
          <div className="dogear-signin-panel__header">
            <p className="dogear-tag">Account access</p>
            <h2 className="dogear-signin-panel__title">Sign in</h2>
          </div>

          {notice ? (
            <div className="dogear-signin-notice" role="status">
              <span className="dogear-signin-notice__icon" aria-hidden="true">
                i
              </span>
              <p>{notice}</p>
            </div>
          ) : null}

          {formError ? (
            <div className="dogear-signin-alert" role="alert">
              <span className="dogear-signin-alert__icon" aria-hidden="true">
                !
              </span>
              <p>{formError}</p>
            </div>
          ) : null}

          <form className="dogear-signin-form" onSubmit={handleSubmit} noValidate>
            <TextField
              label="Email"
              name="email"
              type="email"
              autoComplete="email"
              inputMode="email"
              value={email}
              onChange={(event) => {
                setEmail(event.target.value);
                if (emailError) {
                  setEmailError('');
                }
              }}
              error={emailError}
              disabled={isSubmitting}
              required
            />

            <PasswordField
              label="Password"
              name="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
                if (passwordError) {
                  setPasswordError('');
                }
              }}
              error={passwordError}
              disabled={isSubmitting}
              required
            />

            <Button
              type="submit"
              variant="primary"
              fullWidth
              disabled={isSubmitting}
              aria-busy={isSubmitting || undefined}
            >
              {isSubmitting ? 'Signing in…' : 'Sign in'}
            </Button>
          </form>

          <p className="dogear-signin-panel__admin-note">
            Accounts and password resets are managed by your host administrator.
          </p>
        </section>
      </main>
    </div>
  );
}
