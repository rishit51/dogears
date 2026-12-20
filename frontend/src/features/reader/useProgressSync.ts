import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { getCsrfToken } from '../../lib/http';
import {
  extractStaleProgressState,
  fetchBookProgress,
  markBookCompleted,
  markBookUnread,
  resetBookProgress,
  saveBookProgress,
} from './readerApi';
import type {
  ProgressState,
  ReaderAdapterHandle,
  ReaderLocation,
  ReadingPosition,
} from './readerTypes';

const PROGRESS_SAVE_INTERVAL_MS = 5000;

export type SyncStatus =
  | 'idle'
  | 'saving'
  | 'saved'
  | 'paused'
  | 'conflict'
  | 'error';

export type ProgressConflictState =
  | { kind: 'none' }
  | {
      kind: 'pending_choice';
      serverState: ProgressState;
      localPosition: ReadingPosition;
      localProgress: number;
    }
  | {
      kind: 'staying_here';
      serverState: ProgressState;
      anchorKey: string;
    }
  | {
      kind: 'confirm_share';
      serverState: ProgressState;
      nextPosition: ReadingPosition;
      nextProgress: number;
      nextKey: string;
    };

export function locationToReadingPosition(
  location: ReaderLocation,
): ReadingPosition {
  if (location.kind === 'pdf') {
    return {
      kind: 'pdf',
      page_index: Math.max(0, Math.floor(location.pageIndex)),
      offset_ratio: Number(
        Math.max(0, Math.min(1, location.offsetRatio ?? 0)).toFixed(4),
      ),
    };
  }
  return {
    kind: 'epub',
    spine_ref: location.spineRef,
    anchor: location.anchor,
  };
}

export function readingPositionKey(pos: ReadingPosition | null): string {
  if (!pos) {
    return '__none__';
  }
  if (pos.kind === 'pdf') {
    return `pdf:${pos.page_index}:${pos.offset_ratio.toFixed(3)}`;
  }
  return `epub:${pos.spine_ref}:${pos.anchor}`;
}

export function formatProgressPositionLabel(
  pos: ReadingPosition | null,
  progressPercent: number,
): string {
  const pct = Math.round(progressPercent);
  if (!pos) {
    return `${pct}% (start of book)`;
  }
  if (pos.kind === 'pdf') {
    return `Page ${pos.page_index + 1} · ${pct}%`;
  }
  return `${pct}% (${pos.spine_ref})`;
}

export interface UseProgressSyncOptions {
  bookId: string;
  canOpenContent: boolean;
  adapterRef: MutableRefObject<ReaderAdapterHandle | null>;
}

/**
 * Coordinates M7 reading position restoration, changed-only 5s + final saves,
 * optimistic version conflict handling (Resume / Stay here / movement confirmation),
 * and manual completion, unread, and reset actions.
 */
export function useProgressSync({
  bookId,
  canOpenContent,
  adapterRef,
}: UseProgressSyncOptions) {
  const [progressState, setProgressState] = useState<ProgressState | null>(
    null,
  );
  const [progressLoaded, setProgressLoaded] = useState(false);
  const [progressError, setProgressError] = useState('');
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('idle');
  const [syncMessage, setSyncMessage] = useState('');
  const [conflict, setConflict] = useState<ProgressConflictState>({
    kind: 'none',
  });
  const [isActionBusy, setIsActionBusy] = useState(false);

  const serverLoadedRef = useRef(false);
  const serverStateRef = useRef<ProgressState | null>(null);
  const lastSyncedKeyRef = useRef<string>('__none__');
  const latestLocationRef = useRef<ReaderLocation | null>(null);
  const pendingRestoreRef = useRef<ReadingPosition | null>(null);
  const suppressNextDirtyRef = useRef(false);
  const userMovedRef = useRef(false);
  const isSavingRef = useRef(false);
  const isActionBusyRef = useRef(false);
  const pendingMaxProgressRef = useRef<number | null>(null);
  const writeSeqRef = useRef(0);
  const recheckSeqRef = useRef(0);
  const recheckAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const conflictRef = useRef<ProgressConflictState>({ kind: 'none' });

  const updateConflict = useCallback((next: ProgressConflictState) => {
    conflictRef.current = next;
    setConflict(next);
  }, []);

  const applyServerState = useCallback((state: ProgressState) => {
    serverStateRef.current = state;
    setProgressState(state);
  }, []);

  const navigateAdapterToPosition = useCallback(
    (pos: ReadingPosition | null) => {
      const adapter = adapterRef.current;
      if (!adapter) {
        return false;
      }
      suppressNextDirtyRef.current = true;
      if (!pos) {
        if (adapter.navigateToTarget) {
          adapter.navigateToTarget({
            pageIndex: 0,
            offsetRatio: 0,
            spineRef: null,
            resourceId: null,
            fragment: null,
            anchor: null,
          });
        } else {
          adapter.goToPage(0);
        }
        return true;
      }
      if (pos.kind === 'pdf') {
        if (adapter.navigateToTarget) {
          adapter.navigateToTarget({
            pageIndex: pos.page_index,
            offsetRatio: pos.offset_ratio,
          });
        } else {
          adapter.goToPage(pos.page_index);
        }
        return true;
      }
      if (adapter.navigateToTarget) {
        adapter.navigateToTarget({
          spineRef: pos.spine_ref,
          anchor: pos.anchor,
        });
        return true;
      }
      return false;
    },
    [adapterRef],
  );

  // Perform changed-only progress save if allowed by sync & conflict state
  const performSave = useCallback(
    async ({
      keepalive = false,
      skipUnauthorizedHandler = false,
    }: {
      keepalive?: boolean;
      skipUnauthorizedHandler?: boolean;
    } = {}): Promise<boolean> => {
      if (
        !canOpenContent ||
        !serverLoadedRef.current ||
        !serverStateRef.current ||
        !latestLocationRef.current ||
        isSavingRef.current
      ) {
        return true;
      }

      // Suppress writes whenever a conflict is unresolved or user chose Stay here
      if (conflictRef.current.kind !== 'none') {
        return false;
      }

      const loc = latestLocationRef.current;
      const pos = locationToReadingPosition(loc);
      const key = readingPositionKey(pos);
      const serverFurthest = serverStateRef.current.furthest_progress;
      const trackedMax = pendingMaxProgressRef.current;
      const furthestToSend =
        trackedMax !== null ? Math.max(loc.progressPercent, trackedMax) : undefined;
      const hasHigherPendingMax =
        trackedMax !== null && trackedMax > serverFurthest;

      if (
        serverStateRef.current.version > 0 &&
        serverStateRef.current.current_position === null &&
        !userMovedRef.current &&
        !hasHigherPendingMax
      ) {
        return true;
      }
      if (key === lastSyncedKeyRef.current && !hasHigherPendingMax) {
        return true;
      }

      isSavingRef.current = true;
      writeSeqRef.current += 1;
      recheckAbortRef.current?.abort();
      const sentKey = key;
      const sentFurthest =
        furthestToSend !== undefined ? furthestToSend : loc.progressPercent;
      if (mountedRef.current) {
        setSyncStatus('saving');
        setSyncMessage('Saving progress…');
      }

      try {
        const updated = await saveBookProgress(
          bookId,
          {
            expected_version: serverStateRef.current.version,
            current_position: pos,
            current_progress: loc.progressPercent,
            ...(hasHigherPendingMax && furthestToSend !== undefined
              ? { furthest_progress: furthestToSend }
              : {}),
          },
          { keepalive, skipUnauthorizedHandler },
        );

        if (mountedRef.current) {
          applyServerState(updated);
          lastSyncedKeyRef.current = sentKey;
          if (
            pendingMaxProgressRef.current !== null &&
            pendingMaxProgressRef.current <=
              Math.max(sentFurthest, updated.furthest_progress)
          ) {
            pendingMaxProgressRef.current = null;
          }
          setProgressError('');
          setSyncStatus('saved');
          setSyncMessage(`Saved · ${Math.round(updated.current_progress)}%`);
        }
        return true;
      } catch (error: unknown) {
        const staleState = extractStaleProgressState(error);
        if (staleState) {
          if (mountedRef.current) {
            applyServerState(staleState);
            updateConflict({
              kind: 'pending_choice',
              serverState: staleState,
              localPosition: pos,
              localProgress: loc.progressPercent,
            });
            setSyncStatus('conflict');
            setSyncMessage('Sync conflict detected');
          }
          return false;
        }
        if (mountedRef.current) {
          setSyncStatus('error');
          setSyncMessage(
            error instanceof Error
              ? error.message
              : 'Unable to save reading progress.',
          );
        }
        return false;
      } finally {
        isSavingRef.current = false;
      }
    },
    [applyServerState, bookId, canOpenContent, updateConflict],
  );

  // Recheck GET /progress when returning to a visible tab/window (even if idle)
  const recheckServerProgress = useCallback(async () => {
    if (
      !canOpenContent ||
      !serverLoadedRef.current ||
      !serverStateRef.current ||
      isSavingRef.current ||
      isActionBusyRef.current
    ) {
      return;
    }

    const checkSeq = ++recheckSeqRef.current;
    const startWriteSeq = writeSeqRef.current;
    recheckAbortRef.current?.abort();
    const controller = new AbortController();
    recheckAbortRef.current = controller;

    try {
      const latest = await fetchBookProgress(bookId, controller.signal);
      if (
        controller.signal.aborted ||
        !mountedRef.current ||
        checkSeq !== recheckSeqRef.current ||
        startWriteSeq !== writeSeqRef.current ||
        isSavingRef.current ||
        isActionBusyRef.current ||
        !serverStateRef.current
      ) {
        return;
      }

      if (latest.version <= serverStateRef.current.version) {
        return;
      }

      applyServerState(latest);
      const currentConflict = conflictRef.current;
      if (
        currentConflict.kind === 'staying_here' ||
        currentConflict.kind === 'confirm_share'
      ) {
        updateConflict({
          ...currentConflict,
          serverState: latest,
        });
        return;
      }

      const loc = latestLocationRef.current;
      const localPos = loc
        ? locationToReadingPosition(loc)
        : latest.current_position ?? {
            kind: 'pdf',
            page_index: 0,
            offset_ratio: 0,
          };
      const localPct = loc?.progressPercent ?? serverStateRef.current.current_progress;
      updateConflict({
        kind: 'pending_choice',
        serverState: latest,
        localPosition: localPos,
        localProgress: localPct,
      });
      setSyncStatus('conflict');
      setSyncMessage('Sync conflict detected');
    } catch {
      // Best-effort visibility check; ignore transient/aborted fetches.
    }
  }, [applyServerState, bookId, canOpenContent, updateConflict]);

  // Load initial progress concurrently when book opens
  useEffect(() => {
    mountedRef.current = true;
    serverLoadedRef.current = false;
    serverStateRef.current = null;
    lastSyncedKeyRef.current = '__none__';
    latestLocationRef.current = null;
    pendingRestoreRef.current = null;
    suppressNextDirtyRef.current = false;
    userMovedRef.current = false;
    isSavingRef.current = false;
    isActionBusyRef.current = false;
    pendingMaxProgressRef.current = null;
    writeSeqRef.current += 1;
    recheckSeqRef.current += 1;
    recheckAbortRef.current?.abort();
    recheckAbortRef.current = null;
    setProgressState(null);
    setProgressLoaded(false);
    setProgressError('');
    setSyncStatus('idle');
    setSyncMessage('');
    updateConflict({ kind: 'none' });

    if (!canOpenContent) {
      return () => {
        mountedRef.current = false;
      };
    }

    const controller = new AbortController();
    void getCsrfToken().catch(() => {
      // Best-effort prewarm; protected write requests fetch/retry CSRF on demand.
    });

    fetchBookProgress(bookId, controller.signal)
      .then((state) => {
        if (controller.signal.aborted || !mountedRef.current) {
          return;
        }
        serverLoadedRef.current = true;
        applyServerState(state);
        setProgressLoaded(true);
        lastSyncedKeyRef.current = readingPositionKey(state.current_position);

        if (state.current_position) {
          if (latestLocationRef.current && !userMovedRef.current) {
            const currentPos = locationToReadingPosition(
              latestLocationRef.current,
            );
            const currentKey = readingPositionKey(currentPos);
            const targetKey = readingPositionKey(state.current_position);
            if (currentKey !== targetKey) {
              const applied = navigateAdapterToPosition(state.current_position);
              if (!applied) {
                pendingRestoreRef.current = state.current_position;
              }
            }
          } else if (!userMovedRef.current) {
            pendingRestoreRef.current = state.current_position;
          }
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || !mountedRef.current) {
          return;
        }
        setProgressError(
          error instanceof Error
            ? error.message
            : 'Unable to load reading progress.',
        );
      });

    return () => {
      mountedRef.current = false;
      recheckAbortRef.current?.abort();
      controller.abort();
    };
  }, [
    applyServerState,
    bookId,
    canOpenContent,
    navigateAdapterToPosition,
    updateConflict,
  ]);

  // Receive live adapter location updates
  const handleAdapterLocation = useCallback(
    (loc: ReaderLocation) => {
      const hadPreviousLocation = latestLocationRef.current !== null;
      latestLocationRef.current = loc;
      const pos = locationToReadingPosition(loc);
      const key = readingPositionKey(pos);

      if (suppressNextDirtyRef.current) {
        suppressNextDirtyRef.current = false;
        lastSyncedKeyRef.current = key;
        return;
      }

      if (pendingRestoreRef.current && !userMovedRef.current) {
        const target = pendingRestoreRef.current;
        pendingRestoreRef.current = null;
        if (readingPositionKey(target) !== key) {
          navigateAdapterToPosition(target);
          return;
        }
        lastSyncedKeyRef.current = key;
        return;
      }

      pendingMaxProgressRef.current =
        pendingMaxProgressRef.current === null
          ? loc.progressPercent
          : Math.max(pendingMaxProgressRef.current, loc.progressPercent);

      if (hadPreviousLocation) {
        userMovedRef.current = true;
      }

      const activeConflict = conflictRef.current;
      if (activeConflict.kind === 'staying_here') {
        if (key !== activeConflict.anchorKey) {
          updateConflict({
            kind: 'confirm_share',
            serverState: activeConflict.serverState,
            nextPosition: pos,
            nextProgress: loc.progressPercent,
            nextKey: key,
          });
          setSyncStatus('conflict');
          setSyncMessage('Confirm sharing new reading location');
        }
      } else if (activeConflict.kind === 'confirm_share') {
        updateConflict({
          kind: 'confirm_share',
          serverState: activeConflict.serverState,
          nextPosition: pos,
          nextProgress: loc.progressPercent,
          nextKey: key,
        });
      }
    },
    [navigateAdapterToPosition, updateConflict],
  );

  // Changed-only 5-second interval + visibilitychange / pagehide / unmount final saves
  useEffect(() => {
    if (!canOpenContent || !progressLoaded) {
      return;
    }

    const intervalId = window.setInterval(() => {
      void performSave();
    }, PROGRESS_SAVE_INTERVAL_MS);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        void performSave({
          keepalive: true,
          skipUnauthorizedHandler: true,
        });
      } else if (document.visibilityState === 'visible') {
        void recheckServerProgress();
      }
    };

    const handlePageHide = () => {
      void performSave({
        keepalive: true,
        skipUnauthorizedHandler: true,
      });
    };

    const handlePageShow = () => {
      void recheckServerProgress();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', handlePageShow);
      void performSave({
        keepalive: true,
        skipUnauthorizedHandler: true,
      });
    };
  }, [canOpenContent, performSave, progressLoaded, recheckServerProgress]);

  const flushBeforeExit = useCallback(async () => {
    await performSave({ keepalive: true });
  }, [performSave]);

  const chooseResume = useCallback(() => {
    const currentConflict = conflictRef.current;
    if (currentConflict.kind === 'none') {
      return;
    }
    const server = currentConflict.serverState;
    pendingMaxProgressRef.current = null;
    updateConflict({ kind: 'none' });
    applyServerState(server);
    navigateAdapterToPosition(server.current_position);
    if (server.current_position) {
      lastSyncedKeyRef.current = readingPositionKey(server.current_position);
    } else {
      userMovedRef.current = false;
      lastSyncedKeyRef.current = '__none__';
    }
    setProgressError('');
    setSyncStatus('saved');
    setSyncMessage(`Resumed · ${Math.round(server.current_progress)}%`);
  }, [applyServerState, navigateAdapterToPosition, updateConflict]);

  const chooseStayHere = useCallback(() => {
    const currentConflict = conflictRef.current;
    if (currentConflict.kind !== 'pending_choice') {
      return;
    }
    updateConflict({
      kind: 'staying_here',
      serverState: currentConflict.serverState,
      anchorKey: readingPositionKey(currentConflict.localPosition),
    });
    setSyncStatus('paused');
    setSyncMessage('Staying at local position');
  }, [updateConflict]);

  const confirmShareMovement = useCallback(async () => {
    const currentConflict = conflictRef.current;
    if (currentConflict.kind !== 'confirm_share') {
      return;
    }
    isActionBusyRef.current = true;
    setIsActionBusy(true);
    writeSeqRef.current += 1;
    recheckAbortRef.current?.abort();
    const sentKey = currentConflict.nextKey;
    const trackedMax = pendingMaxProgressRef.current;
    const sentFurthest =
      trackedMax !== null
        ? Math.max(currentConflict.nextProgress, trackedMax)
        : currentConflict.nextProgress;
    try {
      // Recheck latest version before writing so an intervening change re-presents conflict
      const latestServer = await fetchBookProgress(bookId);
      applyServerState(latestServer);

      if (latestServer.version !== currentConflict.serverState.version) {
        updateConflict({
          kind: 'pending_choice',
          serverState: latestServer,
          localPosition: currentConflict.nextPosition,
          localProgress: currentConflict.nextProgress,
        });
        setSyncStatus('conflict');
        setSyncMessage('Another save arrived before sharing');
        return;
      }

      const hasHigherPendingMax =
        trackedMax !== null && trackedMax > latestServer.furthest_progress;
      const saved = await saveBookProgress(bookId, {
        expected_version: latestServer.version,
        current_position: currentConflict.nextPosition,
        current_progress: currentConflict.nextProgress,
        ...(hasHigherPendingMax ? { furthest_progress: sentFurthest } : {}),
      });

      applyServerState(saved);
      lastSyncedKeyRef.current = sentKey;
      if (
        pendingMaxProgressRef.current !== null &&
        pendingMaxProgressRef.current <=
          Math.max(sentFurthest, saved.furthest_progress)
      ) {
        pendingMaxProgressRef.current = null;
      }
      updateConflict({ kind: 'none' });
      setProgressError('');
      setSyncStatus('saved');
      setSyncMessage(`Saved · ${Math.round(saved.current_progress)}%`);
    } catch (error: unknown) {
      const staleState = extractStaleProgressState(error);
      if (staleState) {
        applyServerState(staleState);
        updateConflict({
          kind: 'pending_choice',
          serverState: staleState,
          localPosition: currentConflict.nextPosition,
          localProgress: currentConflict.nextProgress,
        });
        setSyncStatus('conflict');
        setSyncMessage('Sync conflict detected');
      } else {
        setSyncStatus('error');
        setSyncMessage(
          error instanceof Error
            ? error.message
            : 'Unable to share reading position.',
        );
      }
    } finally {
      isActionBusyRef.current = false;
      setIsActionBusy(false);
    }
  }, [applyServerState, bookId, updateConflict]);

  const declineShareMovement = useCallback(() => {
    const currentConflict = conflictRef.current;
    if (currentConflict.kind !== 'confirm_share') {
      return;
    }
    updateConflict({
      kind: 'staying_here',
      serverState: currentConflict.serverState,
      anchorKey: currentConflict.nextKey,
    });
    setSyncStatus('paused');
    setSyncMessage('Staying at local position');
  }, [updateConflict]);

  const runVersionedProgressAction = useCallback(
    async (
      action: (bookId: string, version: number) => Promise<ProgressState>,
      {
        resetToStart = false,
        statusLabel,
      }: { resetToStart?: boolean; statusLabel: string },
    ) => {
      isActionBusyRef.current = true;
      setIsActionBusy(true);
      writeSeqRef.current += 1;
      recheckAbortRef.current?.abort();
      setProgressError('');
      try {
        const baseState =
          serverStateRef.current ?? (await fetchBookProgress(bookId));
        serverLoadedRef.current = true;
        const updated = await action(bookId, baseState.version);
        applyServerState(updated);
        updateConflict({ kind: 'none' });
        if (resetToStart) {
          userMovedRef.current = false;
          pendingMaxProgressRef.current = null;
          navigateAdapterToPosition(null);
          lastSyncedKeyRef.current = '__none__';
        }
        setSyncStatus('saved');
        setSyncMessage(statusLabel);
      } catch (error: unknown) {
        const staleState = extractStaleProgressState(error);
        if (staleState) {
          applyServerState(staleState);
          const localPos = latestLocationRef.current
            ? locationToReadingPosition(latestLocationRef.current)
            : staleState.current_position;
          const localPct = latestLocationRef.current?.progressPercent ?? 0;
          if (localPos) {
            updateConflict({
              kind: 'pending_choice',
              serverState: staleState,
              localPosition: localPos,
              localProgress: localPct,
            });
          } else {
            updateConflict({ kind: 'none' });
          }
          setSyncStatus('conflict');
          setSyncMessage('Progress changed in another session');
          setProgressError(
            'Progress was updated elsewhere before your action could complete.',
          );
        } else {
          setProgressError(
            error instanceof Error
              ? error.message
              : 'Unable to update reading status.',
          );
        }
      } finally {
        isActionBusyRef.current = false;
        setIsActionBusy(false);
      }
    },
    [applyServerState, bookId, navigateAdapterToPosition, updateConflict],
  );

  const handleMarkCompleted = useCallback(
    () =>
      runVersionedProgressAction(markBookCompleted, {
        statusLabel: 'Marked completed',
      }),
    [runVersionedProgressAction],
  );

  const handleMarkUnread = useCallback(
    () =>
      runVersionedProgressAction(markBookUnread, {
        statusLabel: 'Marked unread',
      }),
    [runVersionedProgressAction],
  );

  const handleResetProgress = useCallback(
    () =>
      runVersionedProgressAction(resetBookProgress, {
        resetToStart: true,
        statusLabel: 'Progress reset',
      }),
    [runVersionedProgressAction],
  );

  return {
    progressState,
    progressLoaded,
    progressError,
    syncStatus,
    syncMessage,
    conflict,
    isActionBusy,
    handleAdapterLocation,
    flushBeforeExit,
    chooseResume,
    chooseStayHere,
    confirmShareMovement,
    declineShareMovement,
    handleMarkCompleted,
    handleMarkUnread,
    handleResetProgress,
    saveNow: performSave,
  };
}
