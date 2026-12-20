import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ApiError,
  setUnauthorizedHandler,
  syncCsrfAfterAuthChange,
  type SignInCredentials,
} from '../../lib/http';
import {
  fetchCurrentUser,
  signInAccount,
  signOutAccount,
  signOutAllAccounts,
  type UserAccount,
} from './authApi';

export type AuthStatus =
  | 'loading'
  | 'authenticated'
  | 'unauthenticated'
  | 'error';

export interface AuthContextValue {
  status: AuthStatus;
  user: UserAccount | null;
  currentPath: string;
  intendedPath: string;
  authNotice: string;
  sessionError: string;
  navigate: (to: string, options?: { replace?: boolean }) => void;
  signIn: (credentials: SignInCredentials) => Promise<void>;
  signOut: () => Promise<void>;
  signOutAll: () => Promise<void>;
  retrySessionCheck: () => Promise<void>;
  setUser: (next: UserAccount) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function getBrowserPath(): string {
  if (typeof window === 'undefined') {
    return '/';
  }
  return `${window.location.pathname}${window.location.search}${window.location.hash}` || '/';
}

function normalizeIntendedPath(path: string): string {
  if (!path || path === '/login' || path === '/signin') {
    return '/';
  }
  return path.startsWith('/') ? path : `/${path}`;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [currentPath, setCurrentPath] = useState<string>(getBrowserPath);
  const [intendedPath, setIntendedPath] = useState<string>(() =>
    normalizeIntendedPath(getBrowserPath()),
  );
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [user, setUserState] = useState<UserAccount | null>(null);
  const [authNotice, setAuthNotice] = useState('');
  const [sessionError, setSessionError] = useState('');

  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;

  const navigate = useCallback(
    (to: string, options?: { replace?: boolean }) => {
      const target = to.startsWith('/') ? to : `/${to}`;
      if (typeof window !== 'undefined') {
        if (options?.replace) {
          window.history.replaceState(null, '', target);
        } else {
          window.history.pushState(null, '', target);
        }
      }
      currentPathRef.current = target;
      setCurrentPath(target);
    },
    [],
  );

  const restoreSession = useCallback(async () => {
    setStatus('loading');
    setSessionError('');
    try {
      const account = await fetchCurrentUser({ skipUnauthorizedHandler: true });
      setUserState(account);
      setStatus('authenticated');
      setAuthNotice('');
      if (currentPathRef.current === '/login' || currentPathRef.current === '/signin') {
        navigate('/', { replace: true });
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        setUserState(null);
        setStatus('unauthenticated');
        setIntendedPath(normalizeIntendedPath(currentPathRef.current));
      } else if (error instanceof ApiError) {
        setSessionError(error.message);
        setStatus('error');
      } else {
        setSessionError(
          'Unable to reach Dogear right now. Check your connection and try again.',
        );
        setStatus('error');
      }
    }
  }, [navigate]);

  useEffect(() => {
    void restoreSession();
  }, [restoreSession]);

  useEffect(() => {
    const handlePopState = () => {
      const next = getBrowserPath();
      setCurrentPath(next);
    };
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setIntendedPath(normalizeIntendedPath(currentPathRef.current));
      setUserState(null);
      setStatus('unauthenticated');
      setAuthNotice('Your session ended or expired. Sign in to continue.');
    });

    return () => {
      setUnauthorizedHandler(null);
    };
  }, []);

  const signIn = useCallback(
    async (credentials: SignInCredentials) => {
      const account = await signInAccount(credentials);
      const destination = normalizeIntendedPath(intendedPath);
      setUserState(account);
      setAuthNotice('');
      setSessionError('');
      setStatus('authenticated');
      navigate(destination, { replace: true });
    },
    [intendedPath, navigate],
  );

  const finishExplicitSignOut = useCallback(
    async (noticeMessage: string) => {
      await syncCsrfAfterAuthChange();
      setUserState(null);
      setIntendedPath('/');
      setAuthNotice(noticeMessage);
      setStatus('unauthenticated');
      navigate('/', { replace: true });
    },
    [navigate],
  );

  const signOut = useCallback(async () => {
    try {
      await signOutAccount();
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) {
        throw error;
      }
    }
    await finishExplicitSignOut('You have been signed out.');
  }, [finishExplicitSignOut]);

  const signOutAll = useCallback(async () => {
    try {
      await signOutAllAccounts();
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) {
        throw error;
      }
    }
    await finishExplicitSignOut('Signed out of all devices.');
  }, [finishExplicitSignOut]);

  const setUser = useCallback((next: UserAccount) => {
    setUserState(next);
  }, []);

  return (
    <AuthContext.Provider
      value={{
        status,
        user,
        currentPath,
        intendedPath,
        authNotice,
        sessionError,
        navigate,
        signIn,
        signOut,
        signOutAll,
        retrySessionCheck: restoreSession,
        setUser,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}
