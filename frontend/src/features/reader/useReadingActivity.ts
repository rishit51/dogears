import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import { ApiError } from '../../lib/http';
import { startReadingActivity, updateReadingActivity } from './readerApi';
import type { ReaderLocation, ReadingPosition } from './readerTypes';
import { locationToReadingPosition } from './useProgressSync';

export const ACTIVITY_HEARTBEAT_INTERVAL_MS = 30_000;
export const ACTIVITY_INACTIVITY_PAUSE_MS = 5 * 60 * 1000;

export interface UseReadingActivityOptions {
  bookId: string;
  canOpenContent: boolean;
  analyticsEnabled: boolean;
  location: ReaderLocation | null;
}

function getSafeDeviceLabel(): string | null {
  if (typeof navigator === 'undefined') {
    return null;
  }
  const ua = (navigator.userAgent ?? '').trim();
  if (!ua) {
    return null;
  }
  return ua.slice(0, 255);
}

/**
 * Manages M10 optional reading activity sessions:
 * - starts opt-in session when analytics_enabled is true
 * - sends 30-second heartbeats with monotonic cumulative active seconds
 * - pauses on tab hide or 5 minutes of inactivity and resumes on interaction
 * - closes session with `closed: true` on exit/pagehide (never reopening closed sessions)
 * - degrades silently on `409 analytics_disabled` without disrupting progress sync.
 */
export function useReadingActivity({
  bookId,
  canOpenContent,
  analyticsEnabled,
  location,
}: UseReadingActivityOptions): {
  flushCloseBeforeExit: () => Promise<void>;
} {
  const sessionIdRef = useRef<string | null>(null);
  const startingRef = useRef(false);
  const disabledRef = useRef(false);
  const pausedReasonRef = useRef<'hidden' | 'inactive' | null>(null);
  const accumulatedSecondsRef = useRef(0);
  const activeSliceStartMsRef = useRef<number | null>(null);
  const lastReportedSecondsRef = useRef(0);
  const recordInteraction = useRef<(() => void) | null>(null);
  const inactivityTimerRef = useRef<number | null>(null);
  const latestPositionRef = useRef<ReadingPosition | null>(null);
  const mountedRef = useRef(true);
  const bookIdRef = useRef(bookId);
  bookIdRef.current = bookId;

  const analyticsEnabledRef = useRef(analyticsEnabled);
  analyticsEnabledRef.current = analyticsEnabled;

  if (location) {
    latestPositionRef.current = locationToReadingPosition(location);
  }

  const computeCumulativeSeconds = useCallback(
    (nowMs: number = Date.now()): number => {
      let total = accumulatedSecondsRef.current;
      if (activeSliceStartMsRef.current !== null) {
        total += Math.max(
          0,
          Math.floor((nowMs - activeSliceStartMsRef.current) / 1000),
        );
      }
      const monotonic = Math.max(lastReportedSecondsRef.current, total);
      return monotonic;
    },
    [],
  );

  const pauseAccrual = useCallback(
    (reason: 'hidden' | 'inactive', nowMs: number = Date.now()) => {
      accumulatedSecondsRef.current = computeCumulativeSeconds(nowMs);
      activeSliceStartMsRef.current = null;
      pausedReasonRef.current = reason;
    },
    [computeCumulativeSeconds],
  );

  const resumeAccrual = useCallback((nowMs: number = Date.now()) => {
    pausedReasonRef.current = null;
    if (activeSliceStartMsRef.current === null) {
      activeSliceStartMsRef.current = nowMs;
    }
  }, []);

  const resetLocalCounters = useCallback((nowMs: number = Date.now()) => {
    accumulatedSecondsRef.current = 0;
    lastReportedSecondsRef.current = 0;
    pausedReasonRef.current =
      typeof document !== 'undefined' && document.visibilityState === 'hidden'
        ? 'hidden'
        : null;
    activeSliceStartMsRef.current =
      pausedReasonRef.current === null ? nowMs : null;
  }, []);

  const startFreshSession = useCallback(async () => {
    if (
      !canOpenContent ||
      !analyticsEnabledRef.current ||
      disabledRef.current ||
      sessionIdRef.current ||
      startingRef.current ||
      !latestPositionRef.current
    ) {
      return;
    }
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'hidden'
    ) {
      return;
    }

    startingRef.current = true;
    const startPos = latestPositionRef.current;
    try {
      const created = await startReadingActivity(bookIdRef.current, {
        start_position: startPos,
        device: getSafeDeviceLabel(),
      });
      if (!mountedRef.current || !analyticsEnabledRef.current) {
        // Opted out or unmounted mid-start -> close best-effort immediately
        void updateReadingActivity(
          bookIdRef.current,
          created.id,
          {
            active_duration_seconds: 0,
            end_position: latestPositionRef.current,
            closed: true,
          },
          { keepalive: true, skipUnauthorizedHandler: true },
        ).catch(() => undefined);
        return;
      }
      sessionIdRef.current = created.id;
      resetLocalCounters();
    } catch (error: unknown) {
      if (
        error instanceof ApiError &&
        error.status === 409 &&
        error.code === 'analytics_disabled'
      ) {
        disabledRef.current = true;
      }
    } finally {
      startingRef.current = false;
    }
  }, [canOpenContent, resetLocalCounters]);

  const sendUpdate = useCallback(
    async ({
      closed = false,
      keepalive = false,
      skipUnauthorizedHandler = false,
    }: {
      closed?: boolean;
      keepalive?: boolean;
      skipUnauthorizedHandler?: boolean;
    } = {}) => {
      const sid = sessionIdRef.current;
      if (!sid) {
        return;
      }

      const activeSeconds = computeCumulativeSeconds();
      lastReportedSecondsRef.current = activeSeconds;
      const endPosition = latestPositionRef.current;

      if (closed) {
        // Clear immediately so no future request attempts to reuse/reopen this closed session
        sessionIdRef.current = null;
        activeSliceStartMsRef.current = null;
      }

      try {
        await updateReadingActivity(
          bookIdRef.current,
          sid,
          {
            active_duration_seconds: activeSeconds,
            end_position: endPosition,
            closed,
          },
          { keepalive, skipUnauthorizedHandler },
        );
      } catch (error: unknown) {
        if (error instanceof ApiError && error.status === 409) {
          if (error.code === 'analytics_disabled') {
            disabledRef.current = true;
            sessionIdRef.current = null;
            activeSliceStartMsRef.current = null;
          } else if (error.code === 'activity_session_closed') {
            // Never reopen closed session; if still active & enabled, start a fresh session
            sessionIdRef.current = null;
            if (!closed && analyticsEnabledRef.current && pausedReasonRef.current === null) {
              void startFreshSession();
            }
          }
        }
      }
    },
    [computeCumulativeSeconds, startFreshSession],
  );

  // Start / stop session lifecycle on mount or opt-out toggle
  useEffect(() => {
    mountedRef.current = true;
    disabledRef.current = false;

    if (!canOpenContent || !analyticsEnabled) {
      if (sessionIdRef.current) {
        pauseAccrual('hidden');
        void sendUpdate({
          closed: true,
          keepalive: true,
          skipUnauthorizedHandler: true,
        });
      }
      return () => {
        mountedRef.current = false;
      };
    }

    if (location && !sessionIdRef.current) {
      void startFreshSession();
    }

    return () => {
      mountedRef.current = false;
    };
  }, [
    analyticsEnabled,
    canOpenContent,
    location,
    pauseAccrual,
    sendUpdate,
    startFreshSession,
  ]);

  // 30-second heartbeats, 5-minute inactivity timer, visibility pause/resume, and exit close
  useEffect(() => {
    if (!canOpenContent || !analyticsEnabled) {
      return;
    }

    const scheduleInactivityTimeout = () => {
      if (inactivityTimerRef.current !== null) {
        window.clearTimeout(inactivityTimerRef.current);
      }
      inactivityTimerRef.current = window.setTimeout(() => {
        if (pausedReasonRef.current === null) {
          pauseAccrual('inactive');
          void sendUpdate({ closed: false });
        }
      }, ACTIVITY_INACTIVITY_PAUSE_MS);
    };

    const handleUserInteraction = () => {
      if (
        !analyticsEnabledRef.current ||
        disabledRef.current ||
        (typeof document !== 'undefined' &&
          document.visibilityState === 'hidden')
      ) {
        return;
      }
      if (pausedReasonRef.current === 'inactive') {
        resumeAccrual();
      }
      if (!sessionIdRef.current && latestPositionRef.current) {
        void startFreshSession();
      }
      scheduleInactivityTimeout();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        if (inactivityTimerRef.current !== null) {
          window.clearTimeout(inactivityTimerRef.current);
          inactivityTimerRef.current = null;
        }
        pauseAccrual('hidden');
        void sendUpdate({
          closed: false,
          keepalive: true,
          skipUnauthorizedHandler: true,
        });
      } else if (document.visibilityState === 'visible') {
        resumeAccrual();
        scheduleInactivityTimeout();
        if (!sessionIdRef.current && latestPositionRef.current) {
          void startFreshSession();
        }
      }
    };

    const handlePageHide = () => {
      pauseAccrual('hidden');
      void sendUpdate({
        closed: true,
        keepalive: true,
        skipUnauthorizedHandler: true,
      });
    };

    const heartbeatId = window.setInterval(() => {
      if (pausedReasonRef.current === null && sessionIdRef.current) {
        void sendUpdate({ closed: false });
      }
    }, ACTIVITY_HEARTBEAT_INTERVAL_MS);

    scheduleInactivityTimeout();

    recordInteraction.current = handleUserInteraction;
    const interactionEvents = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
    for (const evtName of interactionEvents) {
      window.addEventListener(evtName, handleUserInteraction, { passive: true });
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      recordInteraction.current = null;
      window.clearInterval(heartbeatId);
      if (inactivityTimerRef.current !== null) {
        window.clearTimeout(inactivityTimerRef.current);
        inactivityTimerRef.current = null;
      }
      for (const evtName of interactionEvents) {
        window.removeEventListener(evtName, handleUserInteraction);
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      if (sessionIdRef.current) {
        pauseAccrual('hidden');
        void sendUpdate({
          closed: true,
          keepalive: true,
          skipUnauthorizedHandler: true,
        });
      }
    };
  }, [
    analyticsEnabled,
    canOpenContent,
    pauseAccrual,
    resumeAccrual,
    sendUpdate,
    startFreshSession,
  ]);

  // Treat reading position changes as active interaction to resume from inactivity
  const prevLocationRef: MutableRefObject<ReaderLocation | null> = useRef(null);
  useEffect(() => {
    if (!location) {
      return;
    }
    // Events inside the EPUB iframe do not bubble to the app window.
    const previous = prevLocationRef.current;
    prevLocationRef.current = location;
    if (previous && JSON.stringify(locationToReadingPosition(previous)) !==
        JSON.stringify(locationToReadingPosition(location))) {
      recordInteraction.current?.();
    }
  }, [location]);

  const flushCloseBeforeExit = useCallback(async () => {
    if (!sessionIdRef.current) {
      return;
    }
    pauseAccrual('hidden');
    await sendUpdate({
      closed: true,
      keepalive: true,
    });
  }, [pauseAccrual, sendUpdate]);

  return {
    flushCloseBeforeExit,
  };
}
