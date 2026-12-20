import { lazy, Suspense, useCallback, useRef, useState } from 'react';
import { AppShell } from './components/layout/AppShell';
import { Button } from './components/ui/Button';
import { ThemeToggle } from './components/ui/ThemeToggle';
import { Wordmark } from './components/ui/Wordmark';
import { AuthProvider, useAuth } from './features/auth/AuthProvider';
import { SignInView } from './features/auth/SignInView';
import {
  HomeView,
  LibraryView,
  TrashView,
} from './features/library/HomeView';
import type { BookSummary } from './features/library/libraryApi';
import { SettingsView } from './features/settings/SettingsView';
import { ThemeProvider } from './theme/ThemeProvider';

const ReaderView = lazy(async () => ({
  default: (await import('./features/reader/ReaderView')).ReaderView,
}));

function extractReaderBookId(pathname: string): string | null {
  const match = /^\/books\/([^/]+)\/?$/.exec(pathname);
  return match ? decodeURIComponent(match[1]) : null;
}

function AuthenticatedRoutes() {
  const { currentPath, navigate } = useAuth();
  const pathname = currentPath.split('?')[0].split('#')[0] || '/';
  const readerBookId = extractReaderBookId(pathname);

  const [readerSeedBook, setReaderSeedBook] = useState<BookSummary | null>(
    null,
  );
  const returnStateRef = useRef<{ path: string; scrollY: number }>({
    path: '/',
    scrollY: 0,
  });

  const handleOpenBook = useCallback(
    (book: BookSummary) => {
      returnStateRef.current = {
        path:
          typeof window !== 'undefined'
            ? `${window.location.pathname}${window.location.search}`
            : currentPath,
        scrollY: typeof window !== 'undefined' ? window.scrollY : 0,
      };
      setReaderSeedBook(book);
      navigate(`/books/${encodeURIComponent(book.id)}`);
    },
    [currentPath, navigate],
  );

  const handleBackFromReader = useCallback(() => {
    const target = returnStateRef.current;
    setReaderSeedBook(null);
    navigate(target.path || '/');
    if (typeof window !== 'undefined' && target.scrollY > 0) {
      window.requestAnimationFrame(() => {
        window.scrollTo?.(0, target.scrollY);
      });
    }
  }, [navigate]);

  if (readerBookId) {
    return (
      <Suspense fallback={<p role="status">Opening book…</p>}>
        <ReaderView
          key={readerBookId}
          bookId={readerBookId}
          initialBook={
            readerSeedBook?.id === readerBookId ? readerSeedBook : null
          }
          onBack={handleBackFromReader}
        />
      </Suspense>
    );
  }

  let viewContent: React.ReactNode;
  if (pathname === '/' || pathname === '') {
    viewContent = <HomeView onOpenBook={handleOpenBook} />;
  } else if (pathname === '/library') {
    viewContent = <LibraryView onOpenBook={handleOpenBook} />;
  } else if (pathname === '/trash') {
    viewContent = <TrashView />;
  } else if (pathname === '/settings') {
    viewContent = <SettingsView />;
  } else {
    viewContent = (
      <section
        className="dogear-card dogear-card--neutral dogear-empty-section"
        aria-labelledby="not-found-heading"
      >
        <p className="dogear-tag">Route unavailable</p>
        <h1 id="not-found-heading" className="dogear-section-heading">
          PAGE NOT AVAILABLE YET
        </h1>
        <p className="dogear-empty-section__copy">
          The destination <code>{pathname}</code> is not available in this
          milestone.
        </p>
        <div className="dogear-empty-section__actions">
          <Button variant="primary" onClick={() => navigate('/')}>
            Go to home
          </Button>
        </div>
      </section>
    );
  }

  return <AppShell>{viewContent}</AppShell>;
}

function DogearContent() {
  const {
    status,
    authNotice,
    sessionError,
    signIn,
    retrySessionCheck,
  } = useAuth();

  if (status === 'loading') {
    return (
      <div className="dogear-shell">
        <header className="dogear-card dogear-card--neutral dogear-signin-header">
          <Wordmark />
          <div className="dogear-signin-header__actions">
            <ThemeToggle />
          </div>
        </header>
        <main>
          <section
            className="dogear-card dogear-card--neutral dogear-empty-section"
            role="status"
            aria-live="polite"
          >
            <p className="dogear-tag">Checking session</p>
            <h1 className="dogear-section-heading">OPENING YOUR LIBRARY…</h1>
          </section>
        </main>
      </div>
    );
  }

  if (status === 'error') {
    return (
      <div className="dogear-shell">
        <header className="dogear-card dogear-card--neutral dogear-signin-header">
          <Wordmark />
          <div className="dogear-signin-header__actions">
            <ThemeToggle />
          </div>
        </header>
        <main>
          <section
            className="dogear-card dogear-card--neutral dogear-empty-section"
            role="alert"
          >
            <p className="dogear-tag">Connection error</p>
            <h1 className="dogear-section-heading">UNABLE TO CHECK SESSION</h1>
            <p className="dogear-empty-section__copy">{sessionError}</p>
            <div className="dogear-empty-section__actions">
              <Button variant="primary" onClick={() => void retrySessionCheck()}>
                Retry
              </Button>
            </div>
          </section>
        </main>
      </div>
    );
  }

  if (status === 'unauthenticated') {
    return <SignInView onSignIn={signIn} notice={authNotice} />;
  }

  return <AuthenticatedRoutes />;
}

/** Root Dogear application shell. */
export function App() {
  return (
    <ThemeProvider>
      <AuthProvider>
        <DogearContent />
      </AuthProvider>
    </ThemeProvider>
  );
}

export default App;
