import type { ReactNode } from 'react';
import { useAuth } from '../../features/auth/AuthProvider';
import { ThemeToggle } from '../ui/ThemeToggle';
import { Wordmark } from '../ui/Wordmark';
import './AppShell.css';

interface AppShellProps {
  children: ReactNode;
}

function getAccountInitial(displayName: string, email: string): string {
  const source = displayName.trim() || email.trim() || '?';
  return source.charAt(0).toUpperCase();
}

const NAV_ITEMS = [
  { path: '/', label: 'Home' },
  { path: '/library', label: 'Library' },
  { path: '/trash', label: 'Trash' },
] as const;

/** Authenticated application header and responsive page container matching the Dogear guide. */
export function AppShell({ children }: AppShellProps) {
  const { user, currentPath, navigate } = useAuth();
  const pathname = currentPath.split('?')[0].split('#')[0] || '/';
  const initial = user ? getAccountInitial(user.display_name, user.email) : '?';

  return (
    <div className="dogear-shell">
      <header className="dogear-card dogear-card--neutral dogear-app-header">
        <a
          href="/"
          className="dogear-app-header__brand"
          aria-label="Dogear home"
          onClick={(event) => {
            event.preventDefault();
            navigate('/');
          }}
        >
          <Wordmark />
        </a>

        <nav className="dogear-app-nav" aria-label="Primary">
          {NAV_ITEMS.map((item) => {
            const isActive = pathname === item.path;
            return (
              <a
                key={item.path}
                href={item.path}
                className={`dogear-app-nav__link ${
                  isActive ? 'dogear-app-nav__link--active' : ''
                }`}
                aria-current={isActive ? 'page' : undefined}
                onClick={(event) => {
                  event.preventDefault();
                  navigate(item.path);
                }}
              >
                {item.label}
              </a>
            );
          })}
        </nav>

        <div className="dogear-app-header__actions">
          <ThemeToggle />
          <button
            type="button"
            className={`dogear-profile-btn ${
              pathname === '/settings' ? 'dogear-profile-btn--active' : ''
            }`}
            aria-label="Account settings"
            aria-current={pathname === '/settings' ? 'page' : undefined}
            title={user ? `Account settings (${user.display_name})` : 'Account settings'}
            onClick={() => navigate('/settings')}
          >
            {initial}
          </button>
        </div>
      </header>

      <main className="dogear-app-main">{children}</main>
    </div>
  );
}
