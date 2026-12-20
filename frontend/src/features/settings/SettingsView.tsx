import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Button } from '../../components/ui/Button';
import { ConfirmDialog } from '../../components/ui/ConfirmDialog';
import { PasswordField } from '../../components/ui/PasswordField';
import { ApiError } from '../../lib/http';
import { useTheme } from '../../theme/ThemeProvider';
import {
  changeAccountPassword,
  deleteReadingHistory,
  listActiveSessions,
  revokeSessionById,
  updateAnalyticsPreference,
  type AuthSession,
} from '../auth/authApi';
import { useAuth } from '../auth/AuthProvider';
import './SettingsView.css';

const MIN_PASSWORD_LENGTH = 15;

type ConfirmAction =
  | { kind: 'logout-all' }
  | { kind: 'delete-history' }
  | { kind: 'revoke-session'; session: AuthSession }
  | null;

function formatTimestamp(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return isoString;
  }
  return date.toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

function formatDeviceLabel(userAgent: string | null): string {
  if (!userAgent || !userAgent.trim()) {
    return 'Unknown device';
  }
  const trimmed = userAgent.trim();
  return trimmed.length > 120 ? `${trimmed.slice(0, 117)}...` : trimmed;
}

function extractErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error && error.message) {
    return error.message === 'Failed to fetch'
      ? 'Unable to reach the server. Check your connection and try again.'
      : error.message;
  }
  return fallback;
}

export interface SettingsViewProps {
  /** Enable M10 activity history deletion action (enabled by default in M10). */
  enableHistoryDeletion?: boolean;
}

/** Account settings view covering appearance, analytics opt-out, password change, and active sessions. */
export function SettingsView({
  enableHistoryDeletion = true,
}: SettingsViewProps = {}) {
  const { user, setUser, signOut, signOutAll } = useAuth();
  const { theme, toggleTheme } = useTheme();

  // Sign-out state
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [accountError, setAccountError] = useState('');

  // Analytics opt-out & history state
  const [isUpdatingAnalytics, setIsUpdatingAnalytics] = useState(false);
  const [privacyStatus, setPrivacyStatus] = useState('');
  const [privacyError, setPrivacyError] = useState('');

  // Password change state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [currentPasswordError, setCurrentPasswordError] = useState('');
  const [newPasswordError, setNewPasswordError] = useState('');
  const [confirmPasswordError, setConfirmPasswordError] = useState('');
  const [passwordStatus, setPasswordStatus] = useState('');
  const [passwordFormError, setPasswordFormError] = useState('');
  const [isChangingPassword, setIsChangingPassword] = useState(false);

  // Active sessions state
  const [sessions, setSessions] = useState<AuthSession[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [isLoadingSessions, setIsLoadingSessions] = useState(true);
  const [isLoadingMoreSessions, setIsLoadingMoreSessions] = useState(false);
  const [sessionsError, setSessionsError] = useState('');
  const [sessionsStatus, setSessionsStatus] = useState('');

  // Confirmation modal state
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null);
  const [isConfirmPending, setIsConfirmPending] = useState(false);
  const [confirmError, setConfirmError] = useState('');

  const loadSessions = useCallback(async () => {
    setIsLoadingSessions(true);
    setSessionsError('');
    try {
      const page = await listActiveSessions();
      setSessions(page.items);
      setNextCursor(page.next_cursor);
    } catch (error) {
      setSessionsError(
        extractErrorMessage(error, 'Unable to load active devices right now.'),
      );
    } finally {
      setIsLoadingSessions(false);
    }
  }, []);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  if (!user) {
    return null;
  }

  const handleLoadMoreSessions = async () => {
    if (!nextCursor || isLoadingMoreSessions) {
      return;
    }
    setIsLoadingMoreSessions(true);
    setSessionsError('');
    try {
      const page = await listActiveSessions(nextCursor);
      setSessions((prev) => {
        const existingIds = new Set(prev.map((item) => item.id));
        const additions = page.items.filter((item) => !existingIds.has(item.id));
        return [...prev, ...additions];
      });
      setNextCursor(page.next_cursor);
    } catch (error) {
      setSessionsError(
        extractErrorMessage(error, 'Unable to load more active devices.'),
      );
    } finally {
      setIsLoadingMoreSessions(false);
    }
  };

  const handleSignOutCurrent = async () => {
    if (isSigningOut) {
      return;
    }
    setIsSigningOut(true);
    setAccountError('');
    try {
      await signOut();
    } catch (error) {
      setAccountError(
        extractErrorMessage(error, 'Unable to sign out right now.'),
      );
      setIsSigningOut(false);
    }
  };

  const handleToggleAnalytics = async (nextEnabled: boolean) => {
    if (isUpdatingAnalytics) {
      return;
    }
    setIsUpdatingAnalytics(true);
    setPrivacyError('');
    setPrivacyStatus('');
    try {
      const updated = await updateAnalyticsPreference(nextEnabled);
      setUser(updated);
      setPrivacyStatus(
        updated.analytics_enabled
          ? 'Reading activity tracking is enabled.'
          : 'Reading activity tracking is paused. Progress sync remains active.',
      );
    } catch (error) {
      setPrivacyError(
        extractErrorMessage(error, 'Unable to update activity preference.'),
      );
    } finally {
      setIsUpdatingAnalytics(false);
    }
  };

  const handlePasswordSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isChangingPassword) {
      return;
    }

    let nextCurrentError = '';
    let nextNewError = '';
    let nextConfirmError = '';

    if (!currentPassword) {
      nextCurrentError = 'Enter your current password.';
    }

    if (!newPassword) {
      nextNewError = 'Enter a new password.';
    } else if (newPassword.length < MIN_PASSWORD_LENGTH) {
      nextNewError = `New password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
    }

    if (!confirmPassword) {
      nextConfirmError = 'Confirm your new password.';
    } else if (newPassword && confirmPassword !== newPassword) {
      nextConfirmError = 'New passwords do not match.';
    }

    setCurrentPasswordError(nextCurrentError);
    setNewPasswordError(nextNewError);
    setConfirmPasswordError(nextConfirmError);
    setPasswordFormError('');
    setPasswordStatus('');

    if (nextCurrentError || nextNewError || nextConfirmError) {
      return;
    }

    setIsChangingPassword(true);
    try {
      await changeAccountPassword({ currentPassword, newPassword });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPasswordStatus('Password updated.');
      await loadSessions();
    } catch (error) {
      setPasswordFormError(
        extractErrorMessage(error, 'Unable to change password right now.'),
      );
    } finally {
      setIsChangingPassword(false);
    }
  };

  const handleConfirmSubmit = async () => {
    if (!confirmAction || isConfirmPending) {
      return;
    }
    setIsConfirmPending(true);
    setConfirmError('');

    try {
      if (confirmAction.kind === 'logout-all') {
        await signOutAll();
        setConfirmAction(null);
      } else if (confirmAction.kind === 'delete-history') {
        await deleteReadingHistory();
        setPrivacyError('');
        setPrivacyStatus('Reading session history deleted.');
        setConfirmAction(null);
      } else if (confirmAction.kind === 'revoke-session') {
        await revokeSessionById(confirmAction.session.id);
        setSessions((prev) =>
          prev.filter((item) => item.id !== confirmAction.session.id),
        );
        setSessionsError('');
        setSessionsStatus('Device session revoked.');
        setConfirmAction(null);
      }
    } catch (error) {
      setConfirmError(
        extractErrorMessage(error, 'Unable to complete that action right now.'),
      );
    } finally {
      setIsConfirmPending(false);
    }
  };

  const dialogConfig = (() => {
    if (!confirmAction) {
      return null;
    }
    switch (confirmAction.kind) {
      case 'logout-all':
        return {
          title: 'Sign out everywhere?',
          confirmLabel: 'Sign out everywhere',
          description: (
            <p>
              This immediately ends every active session for{' '}
              <strong>{user.email}</strong>, including this browser. You will
              need to sign in again on each device.
            </p>
          ),
        };
      case 'delete-history':
        return {
          title: 'Delete reading history?',
          confirmLabel: 'Delete reading history',
          description: (
            <p>
              This permanently removes your recorded reading session history.
              Your books, resume positions, highlights, and bookmarks remain
              intact.
            </p>
          ),
        };
      case 'revoke-session':
        return {
          title: 'Revoke device session?',
          confirmLabel: 'Revoke session',
          description: (
            <p>
              This immediately signs out{' '}
              <strong>{formatDeviceLabel(confirmAction.session.user_agent)}</strong>
              . Its next protected request will fail and require signing in
              again.
            </p>
          ),
        };
    }
  })();

  return (
    <div className="dogear-settings">
      <div className="dogear-settings__heading-row">
        <div>
          <p className="dogear-tag">Account &amp; security</p>
          <h1 className="dogear-section-heading">SETTINGS</h1>
        </div>
      </div>

      <div className="dogear-settings__grid">
        {/* Account & Appearance */}
        <section
          className="dogear-card dogear-card--neutral dogear-settings-card"
          aria-labelledby="settings-account-title"
        >
          <h2 id="settings-account-title" className="dogear-settings-card__title">
            Account &amp; appearance
          </h2>
          <dl className="dogear-account-summary">
            <div>
              <dt className="dogear-tag">Display name</dt>
              <dd>{user.display_name}</dd>
            </div>
            <div>
              <dt className="dogear-tag">Email</dt>
              <dd>{user.email}</dd>
            </div>
          </dl>

          {accountError ? (
            <div className="dogear-inline-alert" role="alert">
              <span aria-hidden="true">!</span>
              <p>{accountError}</p>
            </div>
          ) : null}

          <div className="dogear-settings-card__actions">
            <Button variant="secondary" onClick={toggleTheme}>
              {theme === 'dark' ? 'Use light mode' : 'Use dark mode'}
            </Button>
            <Button
              variant="secondary"
              disabled={isSigningOut}
              aria-busy={isSigningOut || undefined}
              onClick={handleSignOutCurrent}
            >
              {isSigningOut ? 'Signing out…' : 'Sign out'}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                setConfirmError('');
                setConfirmAction({ kind: 'logout-all' });
              }}
            >
              Sign out everywhere
            </Button>
          </div>
        </section>

        {/* Privacy & Reading Activity */}
        <section
          className="dogear-card dogear-card--neutral dogear-settings-card"
          aria-labelledby="settings-privacy-title"
        >
          <h2 id="settings-privacy-title" className="dogear-settings-card__title">
            Reading activity &amp; privacy
          </h2>
          <p className="dogear-settings-card__copy">
            Choose whether Dogear records reading session durations. Disabling
            activity tracking keeps cross-device progress synchronization
            working normally.
          </p>

          <label className="dogear-switch-row">
            <input
              type="checkbox"
              role="switch"
              className="dogear-switch-row__input"
              checked={user.analytics_enabled}
              disabled={isUpdatingAnalytics}
              onChange={(event) => void handleToggleAnalytics(event.target.checked)}
            />
            <span className="dogear-switch-row__label">
              Record reading activity sessions
            </span>
          </label>

          {privacyStatus ? (
            <p className="dogear-inline-status" role="status">
              {privacyStatus}
            </p>
          ) : null}

          {privacyError ? (
            <div className="dogear-inline-alert" role="alert">
              <span aria-hidden="true">!</span>
              <p>{privacyError}</p>
            </div>
          ) : null}

          {enableHistoryDeletion ? (
            <div className="dogear-settings-card__actions">
              <Button
                variant="secondary"
                onClick={() => {
                  setConfirmError('');
                  setConfirmAction({ kind: 'delete-history' });
                }}
              >
                Delete reading history
              </Button>
            </div>
          ) : null}
        </section>

        {/* Change Password */}
        <section
          className="dogear-card dogear-card--neutral dogear-settings-card"
          aria-labelledby="settings-password-title"
        >
          <h2 id="settings-password-title" className="dogear-settings-card__title">
            Change password
          </h2>

          {passwordStatus ? (
            <p className="dogear-inline-status" role="status">
              {passwordStatus}
            </p>
          ) : null}

          {passwordFormError ? (
            <div className="dogear-inline-alert" role="alert">
              <span aria-hidden="true">!</span>
              <p>{passwordFormError}</p>
            </div>
          ) : null}

          <form
            className="dogear-settings-form"
            onSubmit={handlePasswordSubmit}
            noValidate
          >
            <PasswordField
              label="Current password"
              name="current_password"
              autoComplete="current-password"
              value={currentPassword}
              onChange={(event) => {
                setCurrentPassword(event.target.value);
                if (currentPasswordError) {
                  setCurrentPasswordError('');
                }
              }}
              error={currentPasswordError}
              disabled={isChangingPassword}
              required
            />

            <PasswordField
              label="New password"
              name="new_password"
              autoComplete="new-password"
              value={newPassword}
              helperText={`Use at least ${MIN_PASSWORD_LENGTH} characters.`}
              onChange={(event) => {
                setNewPassword(event.target.value);
                if (newPasswordError) {
                  setNewPasswordError('');
                }
              }}
              error={newPasswordError}
              disabled={isChangingPassword}
              required
            />

            <PasswordField
              label="Confirm new password"
              name="confirm_password"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(event) => {
                setConfirmPassword(event.target.value);
                if (confirmPasswordError) {
                  setConfirmPasswordError('');
                }
              }}
              error={confirmPasswordError}
              disabled={isChangingPassword}
              required
            />

            <Button
              type="submit"
              variant="primary"
              disabled={isChangingPassword}
              aria-busy={isChangingPassword || undefined}
            >
              {isChangingPassword ? 'Updating password…' : 'Update password'}
            </Button>
          </form>
        </section>

        {/* Active Devices */}
        <section
          className="dogear-card dogear-card--neutral dogear-settings-card"
          aria-labelledby="settings-sessions-title"
        >
          <div className="dogear-sessions__header">
            <h2 id="settings-sessions-title" className="dogear-settings-card__title">
              Active devices
            </h2>
            <Button
              variant="secondary"
              disabled={isLoadingSessions}
              onClick={() => void loadSessions()}
            >
              Refresh
            </Button>
          </div>

          {sessionsStatus ? (
            <p className="dogear-inline-status" role="status">
              {sessionsStatus}
            </p>
          ) : null}

          {sessionsError ? (
            <div className="dogear-inline-alert" role="alert">
              <span aria-hidden="true">!</span>
              <p>{sessionsError}</p>
            </div>
          ) : null}

          {isLoadingSessions ? (
            <p className="dogear-settings-card__copy" role="status">
              Loading active sessions…
            </p>
          ) : sessions.length === 0 ? (
            <p className="dogear-settings-card__copy">
              No active sessions returned.
            </p>
          ) : (
            <ul className="dogear-sessions-list">
              {sessions.map((session) => (
                <li key={session.id} className="dogear-session-item">
                  <div className="dogear-session-item__main">
                    <div className="dogear-session-item__title-row">
                      <strong className="dogear-session-item__device">
                        {formatDeviceLabel(session.user_agent)}
                      </strong>
                      {session.current ? (
                        <span className="dogear-session-badge">Current device</span>
                      ) : null}
                    </div>
                    <p className="dogear-session-item__meta">
                      Last active{' '}
                      <time dateTime={session.last_active_at}>
                        {formatTimestamp(session.last_active_at)}
                      </time>{' '}
                      · Expires{' '}
                      <time dateTime={session.expires_at}>
                        {formatTimestamp(session.expires_at)}
                      </time>
                    </p>
                  </div>
                  {session.current ? null : (
                    <Button
                      variant="secondary"
                      aria-label={`Revoke session for ${formatDeviceLabel(session.user_agent)}`}
                      onClick={() => {
                        setConfirmError('');
                        setConfirmAction({ kind: 'revoke-session', session });
                      }}
                    >
                      Revoke
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}

          {nextCursor ? (
            <div className="dogear-settings-card__actions">
              <Button
                variant="secondary"
                disabled={isLoadingMoreSessions}
                aria-busy={isLoadingMoreSessions || undefined}
                onClick={() => void handleLoadMoreSessions()}
              >
                {isLoadingMoreSessions ? 'Loading…' : 'Load more devices'}
              </Button>
            </div>
          ) : null}
        </section>
      </div>

      <ConfirmDialog
        open={Boolean(dialogConfig)}
        title={dialogConfig?.title ?? ''}
        description={dialogConfig?.description ?? null}
        confirmLabel={dialogConfig?.confirmLabel ?? 'Confirm'}
        isPending={isConfirmPending}
        error={confirmError}
        onConfirm={() => void handleConfirmSubmit()}
        onCancel={() => {
          if (!isConfirmPending) {
            setConfirmError('');
            setConfirmAction(null);
          }
        }}
      />
    </div>
  );
}
