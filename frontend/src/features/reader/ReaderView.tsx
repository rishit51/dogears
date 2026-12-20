import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { Button } from '../../components/ui/Button';
import { ApiError } from '../../lib/http';
import { useAuth } from '../auth/AuthProvider';
import {
  getBookDetail,
  isBookReadable,
  type BookDetail,
} from '../library/libraryApi';
import { EpubReaderAdapter } from './EpubReaderAdapter';
import { PdfReaderAdapter } from './PdfReaderAdapter';
import { fetchBookOutline } from './readerApi';
import {
  loadReaderPreferences,
  saveReaderPreferences,
} from './readerPreferences';
import type {
  EpubFontFamily,
  EpubTextAlign,
  OutlineNode,
  PageRotation,
  PdfZoomMode,
  ReaderAdapterHandle,
  ReaderHistoryEntry,
  ReaderLocation,
  ReaderMetrics,
  ReaderPreferences,
  ReaderTheme,
  ReadingMode,
  SpreadMode,
} from './readerTypes';
import {
  formatProgressPositionLabel,
  useProgressSync,
} from './useProgressSync';
import { NotebookPanel } from './NotebookPanel';
import { SearchPanel } from './SearchPanel';
import { HIGHLIGHT_COLORS } from './annotationsApi';
import {
  doesBookmarkMatchLocation,
  useAnnotations,
} from './useAnnotations';
import { useInBookSearch } from './useInBookSearch';
import { useReadingActivity } from './useReadingActivity';
import type {
  BookmarkItem,
  HighlightColor,
  HighlightItem,
  ReaderTextSelection,
  SearchBookHit,
} from './readerTypes';
import './ReaderView.css';

export interface ReaderViewProps {
  bookId: string;
  initialBook?: BookDetail | null;
  onBack: () => void;
}

type OpenPanel =
  | 'contents'
  | 'search'
  | 'notebook'
  | 'appearance'
  | 'progress'
  | 'more'
  | null;

const READER_THEMES: Array<{
  id: ReaderTheme;
  label: string;
  swatchBg: string;
  swatchFg: string;
}> = [
  { id: 'light', label: 'Light', swatchBg: '#ffffff', swatchFg: '#191613' },
  { id: 'paper', label: 'Paper', swatchBg: '#fff1d9', swatchFg: '#191613' },
  { id: 'sepia', label: 'Sepia', swatchBg: '#ebd6b2', swatchFg: '#191613' },
  { id: 'dark', label: 'Dark', swatchBg: '#1c1a20', swatchFg: '#fff0d8' },
  { id: 'oled', label: 'OLED', swatchBg: '#000000', swatchFg: '#fff0d8' },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function OutlineList({
  nodes,
  onSelect,
}: {
  nodes: OutlineNode[];
  onSelect: (node: OutlineNode) => void;
}) {
  return (
    <ul className="dogear-outline-list">
      {nodes.map((node, idx) => {
        const hasTarget =
          typeof node.page_index === 'number' || Boolean(node.resource_id);
        return (
          <li
            key={node.id ?? `${node.title}-${idx}`}
            className="dogear-outline-item"
          >
            <button
              type="button"
              className="dogear-outline-item__btn"
              disabled={!hasTarget}
              onClick={() => onSelect(node)}
            >
              <span>{node.title}</span>
              {typeof node.page_index === 'number' ? (
                <span className="dogear-tag">p. {node.page_index + 1}</span>
              ) : null}
            </button>
            {node.children?.length ? (
              <OutlineList nodes={node.children} onSelect={onSelect} />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function locationToHistoryEntry(
  loc: ReaderLocation | null,
): ReaderHistoryEntry | null {
  if (!loc) {
    return null;
  }
  if (loc.kind === 'pdf') {
    return { kind: 'pdf', pageIndex: loc.pageIndex };
  }
  return {
    kind: 'epub',
    resourceId: loc.spineRef,
    anchor: loc.anchor,
  };
}

function isSameHistoryEntry(
  a: ReaderHistoryEntry,
  b: ReaderHistoryEntry,
): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === 'pdf' && b.kind === 'pdf') {
    return a.pageIndex === b.pageIndex;
  }
  if (a.kind === 'epub' && b.kind === 'epub') {
    return (
      a.resourceId === b.resourceId &&
      (a.fragment ?? null) === (b.fragment ?? null) &&
      (a.anchor ?? null) === (b.anchor ?? null)
    );
  }
  return false;
}

/** Format-agnostic reader shell hosting PdfReaderAdapter and EpubReaderAdapter. */
export function ReaderView({ bookId, initialBook, onBack }: ReaderViewProps) {
  const { user } = useAuth();
  const userId = user?.id ?? 'anonymous';

  const adapterRef = useRef<ReaderAdapterHandle | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const hideTimerRef = useRef<number | null>(null);

  const [prefs, setPrefs] = useState<ReaderPreferences>(() =>
    loadReaderPreferences(userId),
  );
  const [book, setBook] = useState<BookDetail | null>(initialBook ?? null);
  const [bookError, setBookError] = useState('');
  const [contentError, setContentError] = useState('');
  const [metrics, setMetrics] = useState<ReaderMetrics>({
    bytesTransferred: 0,
    pageCount: 0,
    hasTextLayer: null,
    firstPageRenderedMs: null,
  });

  // Independent outline state (secondary panel never blocks page 1)
  const [outline, setOutline] = useState<OutlineNode[]>([]);
  const [isLoadingOutline, setIsLoadingOutline] = useState(true);
  const [outlineError, setOutlineError] = useState('');

  // Location & navigation history
  const [location, setLocation] = useState<ReaderLocation | null>(null);
  const [historyStack, setHistoryStack] = useState<ReaderHistoryEntry[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const currentPageIndex =
    location?.kind === 'pdf'
      ? location.pageIndex
      : location?.kind === 'epub'
        ? location.pageIndex
        : 0;

  // Slider preview state (scrubbing previews text only; never commits until release)
  const [scrubPercent, setScrubPercent] = useState<number | null>(null);
  const [pageJumpInput, setPageJumpInput] = useState('');

  // UI chrome state
  const [openPanel, setOpenPanel] = useState<OpenPanel>(null);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [isFocusInsideChrome, setIsFocusInsideChrome] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [pendingSelection, setPendingSelection] =
    useState<ReaderTextSelection | null>(null);
  const [pendingNoteOpen, setPendingNoteOpen] = useState(false);
  const [pendingNoteDraft, setPendingNoteDraft] = useState('');
  const [copyFeedback, setCopyFeedback] = useState('');

  // Reload account-scoped preferences if user changes
  useEffect(() => {
    setPrefs(loadReaderPreferences(userId));
  }, [userId]);

  const updatePrefs = useCallback(
    (updater: (prev: ReaderPreferences) => ReaderPreferences) => {
      setPrefs((prev) => {
        const next = updater(prev);
        saveReaderPreferences(userId, next);
        return next;
      });
    },
    [userId],
  );

  // Load book metadata concurrently
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setBookError('');

    getBookDetail(bookId, controller.signal)
      .then((fresh) => {
        if (!cancelled) {
          setBook(fresh);
        }
      })
      .catch((error: unknown) => {
        if (cancelled || controller.signal.aborted) {
          return;
        }
        setBookError(
          error instanceof ApiError
            ? error.message
            : 'Unable to load book details.',
        );
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [bookId]);

  // Load outline independently
  const loadOutline = useCallback(() => {
    const controller = new AbortController();
    setIsLoadingOutline(true);
    setOutlineError('');
    fetchBookOutline(bookId, controller.signal)
      .then((nodes) => {
        setOutline(nodes);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        setOutlineError(
          error instanceof ApiError
            ? error.message
            : 'Contents could not be loaded.',
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoadingOutline(false);
        }
      });
    return controller;
  }, [bookId]);

  useEffect(() => {
    const controller = loadOutline();
    return () => controller.abort();
  }, [loadOutline]);

  // Track fullscreen changes
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // Auto-hide controls while reading (paused when panel open, focus inside, or scrubbing)
  const scheduleAutoHide = useCallback(() => {
    if (hideTimerRef.current) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    if (openPanel || isFocusInsideChrome || scrubPercent !== null) {
      return;
    }
    hideTimerRef.current = window.setTimeout(() => {
      setControlsVisible(false);
    }, 4500);
  }, [isFocusInsideChrome, openPanel, scrubPercent]);

  useEffect(() => {
    if (controlsVisible) {
      scheduleAutoHide();
    }
    return () => {
      if (hideTimerRef.current) {
        window.clearTimeout(hideTimerRef.current);
      }
    };
  }, [controlsVisible, scheduleAutoHide]);

  // Keyboard navigation
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return;
      }

      if (event.key === 'Escape' && openPanel) {
        setOpenPanel(null);
        return;
      }
      if (event.key === 'ArrowRight' || event.key === 'PageDown') {
        event.preventDefault();
        adapterRef.current?.next();
      } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault();
        adapterRef.current?.prev();
      } else if (event.key === 'Home') {
        event.preventDefault();
        if (location?.kind === 'epub') {
          adapterRef.current?.commitPercent(0);
        } else {
          adapterRef.current?.goToPage(0);
        }
      } else if (event.key === 'End' && metrics.pageCount > 0) {
        event.preventDefault();
        if (location?.kind === 'epub') {
          adapterRef.current?.commitPercent(100);
        } else {
          adapterRef.current?.goToPage(metrics.pageCount - 1);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [location?.kind, metrics.pageCount, openPanel]);

  const applyHistoryEntry = useCallback((entry: ReaderHistoryEntry) => {
    if (entry.kind === 'pdf') {
      adapterRef.current?.goToPage(entry.pageIndex);
      return;
    }
    if (adapterRef.current?.navigateToTarget) {
      adapterRef.current.navigateToTarget({
        resourceId: entry.resourceId,
        fragment: entry.fragment ?? null,
        anchor: entry.anchor ?? null,
      });
    }
  }, []);

  const navigateWithHistory = useCallback(
    (target: ReaderHistoryEntry) => {
      const currentEntry = locationToHistoryEntry(location);
      setHistoryStack((prev) => {
        const sliced = historyIndex >= 0 ? prev.slice(0, historyIndex + 1) : [];
        const nextStack = [...sliced];
        if (
          currentEntry &&
          (nextStack.length === 0 ||
            !isSameHistoryEntry(nextStack[nextStack.length - 1], currentEntry))
        ) {
          nextStack.push(currentEntry);
        }
        if (
          nextStack.length === 0 ||
          !isSameHistoryEntry(nextStack[nextStack.length - 1], target)
        ) {
          nextStack.push(target);
        }
        setHistoryIndex(nextStack.length - 1);
        return nextStack;
      });
      applyHistoryEntry(target);
    },
    [applyHistoryEntry, historyIndex, location],
  );

  const handleHistoryBack = () => {
    if (historyIndex <= 0) {
      return;
    }
    const nextIdx = historyIndex - 1;
    setHistoryIndex(nextIdx);
    applyHistoryEntry(historyStack[nextIdx]);
  };

  const handleHistoryForward = () => {
    if (historyIndex >= historyStack.length - 1) {
      return;
    }
    const nextIdx = historyIndex + 1;
    setHistoryIndex(nextIdx);
    applyHistoryEntry(historyStack[nextIdx]);
  };

  const handleToggleFullscreen = async () => {
    if (typeof document === 'undefined') {
      return;
    }
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (shellRef.current?.requestFullscreen) {
        await shellRef.current.requestFullscreen();
      }
    } catch {
      // Ignore browser fullscreen denial errors.
    }
  };

  const handleDirectPageSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = Number(pageJumpInput.trim());
    if (
      !Number.isInteger(parsed) ||
      parsed < 1 ||
      parsed > metrics.pageCount
    ) {
      return;
    }
    navigateWithHistory({ kind: 'pdf', pageIndex: parsed - 1 });
    setPageJumpInput('');
  };

  const commitSliderScrub = () => {
    if (scrubPercent === null) {
      return;
    }
    const targetPercent = scrubPercent;
    const preview = adapterRef.current?.previewAtPercent(targetPercent);
    setScrubPercent(null);
    if (isEpub) {
      adapterRef.current?.commitPercent(targetPercent);
    } else if (preview) {
      navigateWithHistory({ kind: 'pdf', pageIndex: preview.pageIndex });
    }
  };

  const cancelSliderScrub = () => {
    setScrubPercent(null);
  };

  const sliderPreview = useMemo(() => {
    if (scrubPercent === null) {
      return null;
    }
    return adapterRef.current?.previewAtPercent(scrubPercent) ?? null;
  }, [scrubPercent]);

  const currentPercent = location?.progressPercent ?? 0;
  const displayedSliderValue = scrubPercent ?? currentPercent;

  const format = book?.format.toUpperCase() ?? null;
  const isEpub = format === 'EPUB';
  const isUnsupportedFormat = Boolean(
    book && format !== 'PDF' && format !== 'EPUB',
  );
  const canOpenContent = Boolean(
    book &&
      isBookReadable(book.processing_status) &&
      (format === 'PDF' || format === 'EPUB'),
  );
  const activeReadingMode = isEpub ? prefs.epubMode : prefs.pdfMode;
  const activeSpreadMode = isEpub ? prefs.epubSpread : prefs.pdfSpread;

  const {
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
  } = useProgressSync({
    bookId,
    canOpenContent,
    adapterRef,
  });

  const handleLocationChange = useCallback(
    (nextLoc: ReaderLocation) => {
      setLocation(nextLoc);
      handleAdapterLocation(nextLoc);
    },
    [handleAdapterLocation],
  );

  const {
    readerHighlights,
    readerBookmarks,
    notebookHighlights,
    highlightsNextCursor,
    isLoadingHighlights,
    highlightsError,
    bookmarks,
    bookmarksNextCursor,
    isLoadingBookmarks,
    bookmarksError,
    colorFilter,
    searchQuery,
    sortOrder,
    activeHighlightId,
    commentDrafts,
    commentErrors,
    overlapConflict,
    duplicateBookmark,
    actionError: annotationsActionError,
    isMutating: isMutatingAnnotation,
    setActiveHighlightId,
    setCommentDraft,
    clearOverlapConflict,
    clearDuplicateBookmark,
    applyFilterSort,
    loadMoreHighlights,
    loadMoreBookmarks,
    addHighlight,
    patchHighlightItem,
    removeHighlightItem,
    addBookmarkAtLocation,
    renameBookmarkItem,
    removeBookmarkItem,
  } = useAnnotations({
    bookId,
    canOpenContent,
  });

  const currentBookmark = useMemo(
    () =>
      readerBookmarks.find((bm) => doesBookmarkMatchLocation(bm, location)) ??
      null,
    [location, readerBookmarks],
  );

  const handleCopySelection = useCallback(async () => {
    if (!pendingSelection) {
      return;
    }
    try {
      await navigator.clipboard?.writeText(pendingSelection.selectedText);
      setCopyFeedback('Copied');
    } catch {
      setCopyFeedback('Copy unavailable');
    }
  }, [pendingSelection]);

  const handleCreateSelectionHighlight = useCallback(
    async (color: HighlightColor) => {
      if (!pendingSelection) {
        return;
      }
      updatePrefs((prev) => ({ ...prev, lastHighlightColor: color }));
      const created = await addHighlight({
        selected_text: pendingSelection.selectedText,
        anchor: pendingSelection.anchor,
        color,
        comment: pendingNoteDraft.trim() ? pendingNoteDraft.trim() : null,
      });
      if (created) {
        setPendingSelection(null);
        setPendingNoteDraft('');
        setPendingNoteOpen(false);
        setCopyFeedback('');
        window.getSelection?.()?.removeAllRanges?.();
      }
    },
    [addHighlight, pendingNoteDraft, pendingSelection, updatePrefs],
  );

  const handleJumpToHighlight = useCallback(
    (hl: HighlightItem) => {
      if (hl.anchor.kind === 'pdf') {
        navigateWithHistory({
          kind: 'pdf',
          pageIndex: hl.anchor.start_page_index,
        });
      } else {
        setHistoryStack((prev) => {
          const sliced = historyIndex >= 0 ? prev.slice(0, historyIndex + 1) : [];
          const nextEntry: ReaderHistoryEntry = {
            kind: 'epub',
            resourceId: hl.anchor.kind === 'epub' ? hl.anchor.start_spine_ref : '',
            anchor: hl.anchor.kind === 'epub' ? hl.anchor.start_anchor : null,
          };
          const currentEntry = locationToHistoryEntry(location);
          const stack = [...sliced];
          if (
            currentEntry &&
            (stack.length === 0 ||
              !isSameHistoryEntry(stack[stack.length - 1], currentEntry))
          ) {
            stack.push(currentEntry);
          }
          stack.push(nextEntry);
          setHistoryIndex(stack.length - 1);
          return stack;
        });
        adapterRef.current?.navigateToTarget?.({
          spineRef: hl.anchor.start_spine_ref,
          anchor: hl.anchor.start_anchor,
        });
      }
    },
    [historyIndex, location, navigateWithHistory],
  );

  const handleJumpToBookmark = useCallback(
    (bm: BookmarkItem) => {
      if (bm.position.kind === 'pdf') {
        navigateWithHistory({
          kind: 'pdf',
          pageIndex: bm.position.page_index,
        });
      } else {
        setHistoryStack((prev) => {
          const sliced = historyIndex >= 0 ? prev.slice(0, historyIndex + 1) : [];
          const nextEntry: ReaderHistoryEntry = {
            kind: 'epub',
            resourceId: bm.position.kind === 'epub' ? bm.position.spine_ref : '',
            anchor: bm.position.kind === 'epub' ? bm.position.anchor : null,
          };
          const currentEntry = locationToHistoryEntry(location);
          const stack = [...sliced];
          if (
            currentEntry &&
            (stack.length === 0 ||
              !isSameHistoryEntry(stack[stack.length - 1], currentEntry))
          ) {
            stack.push(currentEntry);
          }
          stack.push(nextEntry);
          setHistoryIndex(stack.length - 1);
          return stack;
        });
        adapterRef.current?.navigateToTarget?.({
          spineRef: bm.position.spine_ref,
          anchor: bm.position.anchor,
        });
      }
    },
    [historyIndex, location, navigateWithHistory],
  );

  const { flushCloseBeforeExit: flushActivityExit } = useReadingActivity({
    bookId,
    canOpenContent,
    analyticsEnabled: Boolean(user?.analytics_enabled),
    location,
  });

  const handleNavigateSearchHit = useCallback(
    (hit: SearchBookHit) => {
      if (isEpub) {
        const spineKey = hit.resource_id ?? hit.source_reference;
        if (!spineKey) {
          return;
        }
        setHistoryStack((prev) => {
          const sliced = historyIndex >= 0 ? prev.slice(0, historyIndex + 1) : [];
          const nextEntry: ReaderHistoryEntry = {
            kind: 'epub',
            resourceId: spineKey,
            fragment: null,
            anchor: null,
          };
          const currentEntry = locationToHistoryEntry(location);
          const stack = [...sliced];
          if (
            currentEntry &&
            (stack.length === 0 ||
              !isSameHistoryEntry(stack[stack.length - 1], currentEntry))
          ) {
            stack.push(currentEntry);
          }
          stack.push(nextEntry);
          setHistoryIndex(stack.length - 1);
          return stack;
        });
        adapterRef.current?.navigateToTarget?.({
          spineRef: hit.source_reference,
          resourceId: hit.resource_id,
          fragment: null,
          anchor: null,
        });
      } else {
        navigateWithHistory({ kind: 'pdf', pageIndex: hit.position });
      }
    },
    [historyIndex, isEpub, location, navigateWithHistory],
  );

  const {
    query: searchInBookQuery,
    hits: searchHits,
    nextCursor: searchNextCursor,
    isSearching: isSearchingBook,
    isLoadingMore: isLoadingMoreSearch,
    searchError: inBookSearchError,
    hasSearched: hasSearchedBook,
    lastLatencyMs: searchLatencyMs,
    selectedCandidateIndex,
    occurrenceIndex: searchOccurrenceIndex,
    resolutionReport: searchResolutionReport,
    activeSearchTarget,
    setResolutionReport: setSearchResolutionReport,
    runSearch: runInBookSearch,
    selectCandidate: selectSearchCandidate,
    goToNextMatch: goToNextSearchMatch,
    goToPrevMatch: goToPrevSearchMatch,
    loadMoreResults: loadMoreSearchResults,
    clearSearch: clearInBookSearch,
  } = useInBookSearch({
    bookId,
    canOpenContent,
    onNavigateCandidate: handleNavigateSearchHit,
  });

  const isSearchAvailable =
    book?.search_available !== false &&
    (!book?.available_tools ||
      Array.isArray(book.available_tools) ||
      book.available_tools.search !== false);

  const handleExitReader = useCallback(async () => {
    await Promise.all([flushBeforeExit(), flushActivityExit()]);
    onBack();
  }, [flushActivityExit, flushBeforeExit, onBack]);

  const zoomPercent = Math.round(prefs.pdfZoomScale * 100);
  const rotatePage = () => {
    updatePrefs((prev) => ({
      ...prev,
      pdfRotation: (((prev.pdfRotation + 90) % 360) as PageRotation),
    }));
  };

  return (
    <div
      ref={shellRef}
      className={`dogear-reader dogear-reader--${prefs.theme}`}
      data-reader-theme={prefs.theme}
      onMouseMove={() => {
        if (!controlsVisible) {
          setControlsVisible(true);
        } else {
          scheduleAutoHide();
        }
      }}
    >
      {/* Top reader toolbar */}
      <header
        className={`dogear-card dogear-card--neutral dogear-reader__toolbar ${
          controlsVisible || openPanel || isFocusInsideChrome
            ? ''
            : 'dogear-reader__chrome--hidden'
        }`}
        onFocusCapture={() => setIsFocusInsideChrome(true)}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setIsFocusInsideChrome(false);
          }
        }}
      >
        <div className="dogear-reader__toolbar-left">
          <Button variant="secondary" onClick={() => void handleExitReader()}>
            ← Back
          </Button>
          <div className="dogear-reader__title-wrap">
            <strong className="dogear-reader__book-title">
              {book?.title ?? 'Loading book…'}
            </strong>
            {location?.chapterTitle ? (
              <span className="dogear-reader__chapter">
                {location.chapterTitle}
              </span>
            ) : null}
          </div>
        </div>

        <div className="dogear-reader__toolbar-actions">
          {syncMessage ? (
            <span
              className={`dogear-tag dogear-reader__sync-badge ${
                syncStatus === 'conflict' || syncStatus === 'error'
                  ? 'dogear-reader__sync-badge--warn'
                  : ''
              }`}
            >
              {syncMessage}
            </span>
          ) : null}
          <Button
            variant="secondary"
            disabled={historyIndex <= 0}
            aria-label="History back"
            onClick={handleHistoryBack}
          >
            ‹
          </Button>
          <Button
            variant="secondary"
            disabled={historyIndex >= historyStack.length - 1}
            aria-label="History forward"
            onClick={handleHistoryForward}
          >
            ›
          </Button>
          <Button
            variant={openPanel === 'contents' ? 'primary' : 'secondary'}
            aria-expanded={openPanel === 'contents'}
            onClick={() =>
              setOpenPanel((prev) => (prev === 'contents' ? null : 'contents'))
            }
          >
            Contents
          </Button>
          <Button
            variant={openPanel === 'search' ? 'primary' : 'secondary'}
            className="dogear-reader__desktop-tool"
            aria-expanded={openPanel === 'search'}
            onClick={() =>
              setOpenPanel((prev) => (prev === 'search' ? null : 'search'))
            }
          >
            Search
          </Button>
          <Button
            variant={openPanel === 'notebook' ? 'primary' : 'secondary'}
            className="dogear-reader__desktop-tool"
            aria-expanded={openPanel === 'notebook'}
            onClick={() =>
              setOpenPanel((prev) => (prev === 'notebook' ? null : 'notebook'))
            }
          >
            Notebook ({readerHighlights.length + readerBookmarks.length})
          </Button>
          <Button
            variant={currentBookmark ? 'primary' : 'secondary'}
            disabled={!location || isMutatingAnnotation}
            aria-pressed={Boolean(currentBookmark)}
            onClick={() => {
              if (currentBookmark) {
                setOpenPanel('notebook');
              } else {
                void addBookmarkAtLocation(location);
              }
            }}
          >
            {currentBookmark ? 'Bookmarked' : 'Bookmark'}
          </Button>
          <Button
            variant={openPanel === 'appearance' ? 'primary' : 'secondary'}
            className="dogear-reader__desktop-tool"
            aria-expanded={openPanel === 'appearance'}
            onClick={() =>
              setOpenPanel((prev) =>
                prev === 'appearance' ? null : 'appearance',
              )
            }
          >
            Appearance
          </Button>
          <Button
            variant={openPanel === 'progress' ? 'primary' : 'secondary'}
            className="dogear-reader__desktop-tool"
            aria-expanded={openPanel === 'progress'}
            onClick={() => {
              setConfirmingReset(false);
              setOpenPanel((prev) =>
                prev === 'progress' ? null : 'progress',
              );
            }}
          >
            Progress
          </Button>
          <Button
            variant="secondary"
            className="dogear-reader__desktop-tool"
            aria-pressed={isFullscreen}
            onClick={() => void handleToggleFullscreen()}
          >
            {isFullscreen ? 'Exit full' : 'Fullscreen'}
          </Button>
          <Button
            variant={openPanel === 'more' ? 'primary' : 'secondary'}
            className="dogear-reader__mobile-more"
            aria-expanded={openPanel === 'more'}
            onClick={() =>
              setOpenPanel((prev) => (prev === 'more' ? null : 'more'))
            }
          >
            More
          </Button>
        </div>
      </header>

      {!controlsVisible && !openPanel && !isFocusInsideChrome ? (
        <button
          type="button"
          className="dogear-reader__reveal-btn"
          aria-label="Show reader controls"
          onClick={() => setControlsVisible(true)}
        >
          Show controls
        </button>
      ) : null}

      {/* Progress conflict / next movement confirmation banner */}
      {conflict.kind === 'pending_choice' ? (
        <section
          className="dogear-card dogear-card--neutral dogear-reader__conflict"
          role="alert"
          aria-label="Reading progress conflict"
        >
          <div className="dogear-reader__conflict-copy">
            <strong>Reading position changed on another session</strong>
            <p>
              Other device is at{' '}
              {formatProgressPositionLabel(
                conflict.serverState.current_position,
                conflict.serverState.current_progress,
              )}
              {' · '}This device is at{' '}
              {formatProgressPositionLabel(
                conflict.localPosition,
                conflict.localProgress,
              )}
              .
            </p>
          </div>
          <div className="dogear-reader__conflict-actions">
            <Button variant="primary" onClick={chooseResume}>
              Resume
            </Button>
            <Button variant="secondary" onClick={chooseStayHere}>
              Stay here
            </Button>
          </div>
        </section>
      ) : conflict.kind === 'staying_here' ? (
        <section
          className="dogear-card dogear-card--neutral dogear-reader__conflict"
          aria-label="Local reading mode"
        >
          <div className="dogear-reader__conflict-copy">
            <strong>Staying at local position</strong>
            <p>
              Idle auto-saves are paused (synced session is at{' '}
              {formatProgressPositionLabel(
                conflict.serverState.current_position,
                conflict.serverState.current_progress,
              )}
              ).
            </p>
          </div>
          <div className="dogear-reader__conflict-actions">
            <Button variant="secondary" onClick={chooseResume}>
              Resume synced position
            </Button>
          </div>
        </section>
      ) : conflict.kind === 'confirm_share' ? (
        <section
          className="dogear-card dogear-card--neutral dogear-reader__conflict"
          role="alert"
          aria-label="Share updated reading position"
        >
          <div className="dogear-reader__conflict-copy">
            <strong>Share this new reading position?</strong>
            <p>
              Share{' '}
              {formatProgressPositionLabel(
                conflict.nextPosition,
                conflict.nextProgress,
              )}{' '}
              across your devices? Synced session is currently at{' '}
              {formatProgressPositionLabel(
                conflict.serverState.current_position,
                conflict.serverState.current_progress,
              )}
              .
            </p>
          </div>
          <div className="dogear-reader__conflict-actions">
            <Button
              variant="primary"
              disabled={isActionBusy}
              onClick={() => void confirmShareMovement()}
            >
              {isActionBusy ? 'Checking…' : 'Share this position'}
            </Button>
            <Button
              variant="secondary"
              disabled={isActionBusy}
              onClick={declineShareMovement}
            >
              Keep local only
            </Button>
          </div>
        </section>
      ) : null}

      {overlapConflict ? (
        <section
          className="dogear-card dogear-card--neutral dogear-reader__conflict"
          role="alert"
          aria-label="Highlight overlap notice"
        >
          <div className="dogear-reader__conflict-copy">
            <strong>Overlaps an existing highlight</strong>
            <p>
              Overlapping highlights are disabled. Open the existing highlight
              to update its color or comment.
            </p>
          </div>
          <div className="dogear-reader__conflict-actions">
            <Button
              variant="primary"
              onClick={() => {
                const targetId = overlapConflict.existingHighlightId;
                if (overlapConflict.draftComment.trim()) {
                  setCommentDraft(targetId, overlapConflict.draftComment);
                }
                setActiveHighlightId(targetId);
                setPendingSelection(null);
                setPendingNoteDraft('');
                setPendingNoteOpen(false);
                clearOverlapConflict();
                setOpenPanel('notebook');
              }}
            >
              Edit existing highlight
            </Button>
            <Button
              variant="secondary"
              onClick={() => clearOverlapConflict()}
            >
              Dismiss
            </Button>
          </div>
        </section>
      ) : null}

      {duplicateBookmark ? (
        <section
          className="dogear-card dogear-card--neutral dogear-reader__conflict"
          role="alert"
          aria-label="Duplicate bookmark notice"
        >
          <div className="dogear-reader__conflict-copy">
            <strong>Bookmark already exists at this position</strong>
            <p>
              One canonical bookmark is stored per PDF page or EPUB location.
            </p>
          </div>
          <div className="dogear-reader__conflict-actions">
            <Button
              variant="primary"
              onClick={() => {
                clearDuplicateBookmark();
                setOpenPanel('notebook');
              }}
            >
              View in Notebook
            </Button>
            <Button
              variant="secondary"
              onClick={() => clearDuplicateBookmark()}
            >
              Dismiss
            </Button>
          </div>
        </section>
      ) : null}

      {pendingSelection ? (
        <section
          className="dogear-card dogear-card--neutral dogear-reader__selection-bar"
          aria-label="Text selection actions"
          onMouseDown={(event) => event.preventDefault()}
        >
          <div className="dogear-reader__selection-top">
            <span className="dogear-tag">
              Selected: “{pendingSelection.selectedText.slice(0, 64)}
              {pendingSelection.selectedText.length > 64 ? '…' : ''}”
            </span>
            <div className="dogear-reader__btn-group">
              <Button
                variant="secondary"
                onClick={() => void handleCopySelection()}
              >
                {copyFeedback || 'Copy'}
              </Button>
              <Button
                variant="primary"
                disabled={isMutatingAnnotation}
                onClick={() =>
                  void handleCreateSelectionHighlight(prefs.lastHighlightColor)
                }
              >
                Highlight ({prefs.lastHighlightColor})
              </Button>
              {HIGHLIGHT_COLORS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`dogear-color-chip ${
                    prefs.lastHighlightColor === c.id
                      ? 'dogear-color-chip--selected'
                      : ''
                  }`}
                  aria-label={`Highlight ${c.label}`}
                  style={{ backgroundColor: c.swatchVar }}
                  disabled={isMutatingAnnotation}
                  onClick={() => void handleCreateSelectionHighlight(c.id)}
                >
                  {c.label}
                </button>
              ))}
              <Button
                variant="secondary"
                onClick={() => setPendingNoteOpen((prev) => !prev)}
              >
                {pendingNoteOpen ? 'Hide note' : 'Add note'}
              </Button>
              <Button
                variant="secondary"
                onClick={() => {
                  setPendingSelection(null);
                  setPendingNoteDraft('');
                  setPendingNoteOpen(false);
                  setCopyFeedback('');
                  clearOverlapConflict();
                }}
              >
                Dismiss
              </Button>
            </div>
          </div>

          {pendingNoteOpen ? (
            <div className="dogear-reader__selection-note">
              <textarea
                rows={2}
                aria-label="New highlight note"
                placeholder="Write an optional comment for this highlight…"
                className="dogear-book-dialog__textarea"
                value={pendingNoteDraft}
                onChange={(event) => setPendingNoteDraft(event.target.value)}
                onMouseDown={(event) => event.stopPropagation()}
              />
            </div>
          ) : null}

          {annotationsActionError && !overlapConflict ? (
            <p className="dogear-inline-alert" role="alert">
              {annotationsActionError}
            </p>
          ) : null}
        </section>
      ) : null}

      {/* Main reading canvas + optional secondary drawer */}
      <div className="dogear-reader__stage">
        {bookError && !book ? (
          <div className="dogear-card dogear-card--neutral dogear-reader__error" role="alert">
            <p>{bookError}</p>
            <Button variant="primary" onClick={onBack}>
              Back to library
            </Button>
          </div>
        ) : !book ? (
          <div className="dogear-card dogear-card--neutral dogear-reader__error" role="status">
            <p>Loading document…</p>
          </div>
        ) : !isBookReadable(book.processing_status) ? (
          <div className="dogear-card dogear-card--neutral dogear-reader__error" role="alert">
            <p>
              This book is currently {book.processing_status} and cannot be
              opened yet.
            </p>
            <Button variant="primary" onClick={onBack}>
              Back to library
            </Button>
          </div>
        ) : isUnsupportedFormat ? (
          <div className="dogear-card dogear-card--neutral dogear-reader__error" role="status">
            <p>
              Unsupported format ({book.format}). Only PDF and EPUB books open
              in the reader.
            </p>
            <Button variant="primary" onClick={onBack}>
              Back to library
            </Button>
          </div>
        ) : contentError ? (
          <div className="dogear-card dogear-card--neutral dogear-reader__error" role="alert">
            <p>{contentError}</p>
            <Button variant="primary" onClick={onBack}>
              Back to library
            </Button>
          </div>
        ) : canOpenContent && isEpub ? (
          <EpubReaderAdapter
            bookId={bookId}
            readingMode={prefs.epubMode}
            spreadMode={prefs.epubSpread}
            theme={prefs.theme}
            fontFamily={prefs.epubFontFamily}
            fontSize={prefs.epubFontSize}
            lineHeight={prefs.epubLineHeight}
            margin={prefs.epubMargin}
            textAlign={prefs.epubTextAlign}
            outline={outline}
            highlights={readerHighlights}
            activeHighlightId={activeHighlightId}
            activeSearchTarget={activeSearchTarget}
            adapterRef={adapterRef}
            onMetricsChange={setMetrics}
            onLocationChange={handleLocationChange}
            onInternalLinkNavigate={({ resourceId, fragment }) =>
              navigateWithHistory({
                kind: 'epub',
                resourceId,
                fragment: fragment ?? null,
              })
            }
            onTextSelection={(sel) => {
              setCopyFeedback('');
              setPendingSelection(sel);
            }}
            onSelectHighlight={(hid) => {
              setActiveHighlightId(hid);
              setOpenPanel('notebook');
            }}
            onSearchMatchReport={setSearchResolutionReport}
            onError={(err) => setContentError(err.message)}
            onCenterTap={() => setControlsVisible((prev) => !prev)}
          />
        ) : canOpenContent ? (
          <PdfReaderAdapter
            bookId={bookId}
            readingMode={prefs.pdfMode}
            spreadMode={prefs.pdfSpread}
            zoomMode={prefs.pdfZoomMode}
            zoomScale={prefs.pdfZoomScale}
            rotation={prefs.pdfRotation}
            outline={outline}
            highlights={readerHighlights}
            activeHighlightId={activeHighlightId}
            activeSearchTarget={activeSearchTarget}
            adapterRef={adapterRef}
            onMetricsChange={setMetrics}
            onLocationChange={handleLocationChange}
            onInternalLinkNavigate={(pageIdx) =>
              navigateWithHistory({ kind: 'pdf', pageIndex: pageIdx })
            }
            onTextSelection={(sel) => {
              setCopyFeedback('');
              setPendingSelection(sel);
            }}
            onSelectHighlight={(hid) => {
              setActiveHighlightId(hid);
              setOpenPanel('notebook');
            }}
            onSearchMatchReport={setSearchResolutionReport}
            onError={(err) => setContentError(err.message)}
            onCenterTap={() => setControlsVisible((prev) => !prev)}
            onPinchZoom={(nextScale) =>
              updatePrefs((prev) => ({
                ...prev,
                pdfZoomMode: 'custom',
                pdfZoomScale: nextScale,
              }))
            }
          />
        ) : null}

        {/* Secondary panel: Contents */}
        {openPanel === 'contents' ? (
          <aside
            className="dogear-card dogear-card--neutral dogear-reader__panel"
            aria-label="Table of contents"
          >
            <div className="dogear-reader__panel-header">
              <h2>Contents</h2>
              <button
                type="button"
                className="dogear-dialog__close"
                aria-label="Close contents"
                onClick={() => setOpenPanel(null)}
              >
                ✕
              </button>
            </div>

            {isLoadingOutline ? (
              <p className="dogear-move-status" role="status">
                Loading contents…
              </p>
            ) : outlineError ? (
              <div className="dogear-inline-alert" role="alert">
                <p>{outlineError}</p>
                <Button variant="secondary" onClick={() => loadOutline()}>
                  Retry
                </Button>
              </div>
            ) : outline.length === 0 ? (
              <p className="dogear-move-status">
                No table of contents available for this document.
              </p>
            ) : (
              <OutlineList
                nodes={outline}
                onSelect={(node) => {
                  if (isEpub && node.resource_id) {
                    navigateWithHistory({
                      kind: 'epub',
                      resourceId: node.resource_id,
                      fragment: node.fragment ?? null,
                    });
                  } else if (typeof node.page_index === 'number') {
                    navigateWithHistory({
                      kind: 'pdf',
                      pageIndex: node.page_index,
                    });
                  }
                }}
              />
            )}
          </aside>
        ) : null}

        {/* Secondary panel: Appearance / More */}
        {openPanel === 'appearance' || openPanel === 'more' ? (
          <aside
            className="dogear-card dogear-card--neutral dogear-reader__panel"
            aria-label="Reader appearance and display"
          >
            <div className="dogear-reader__panel-header">
              <h2>Appearance &amp; view</h2>
              <button
                type="button"
                className="dogear-dialog__close"
                aria-label="Close appearance"
                onClick={() => setOpenPanel(null)}
              >
                ✕
              </button>
            </div>

            <div className="dogear-reader__panel-section">
              <span className="dogear-tag">Reading theme</span>
              <div className="dogear-theme-swatches">
                {READER_THEMES.map((item) => {
                  const selected = prefs.theme === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`dogear-theme-swatch ${
                        selected ? 'dogear-theme-swatch--selected' : ''
                      }`}
                      style={{
                        backgroundColor: item.swatchBg,
                        color: item.swatchFg,
                      }}
                      aria-pressed={selected}
                      onClick={() =>
                        updatePrefs((prev) => ({ ...prev, theme: item.id }))
                      }
                    >
                      {selected && <span aria-hidden="true">✓ </span>}
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="dogear-reader__panel-section">
              <span className="dogear-tag">Layout mode</span>
              <div className="dogear-reader__btn-group">
                {(['scroll', 'paginated'] as ReadingMode[]).map((mode) => (
                  <Button
                    key={mode}
                    variant={
                      activeReadingMode === mode ? 'primary' : 'secondary'
                    }
                    aria-pressed={activeReadingMode === mode}
                    onClick={() =>
                      updatePrefs((prev) =>
                        isEpub
                          ? { ...prev, epubMode: mode }
                          : { ...prev, pdfMode: mode },
                      )
                    }
                  >
                    {mode === 'scroll' ? 'Scroll' : 'Paginated'}
                  </Button>
                ))}
              </div>
            </div>

            {activeReadingMode === 'paginated' ? (
              <div className="dogear-reader__panel-section">
                <span className="dogear-tag">Page spread</span>
                <div className="dogear-reader__btn-group">
                  {(['single', 'two-page'] as SpreadMode[]).map((spread) => (
                    <Button
                      key={spread}
                      variant={
                        activeSpreadMode === spread ? 'primary' : 'secondary'
                      }
                      aria-pressed={activeSpreadMode === spread}
                      onClick={() =>
                        updatePrefs((prev) =>
                          isEpub
                            ? { ...prev, epubSpread: spread }
                            : { ...prev, pdfSpread: spread },
                        )
                      }
                    >
                      {spread === 'single' ? 'Single page' : 'Two-page spread'}
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}

            {isEpub ? (
              <>
                <div className="dogear-reader__panel-section">
                  <span className="dogear-tag">Font family</span>
                  <div className="dogear-reader__btn-group">
                    {(
                      [
                        ['serif', 'Serif'],
                        ['sans', 'Sans'],
                        ['mono', 'Mono'],
                      ] as Array<[EpubFontFamily, string]>
                    ).map(([family, label]) => (
                      <Button
                        key={family}
                        variant={
                          prefs.epubFontFamily === family
                            ? 'primary'
                            : 'secondary'
                        }
                        aria-pressed={prefs.epubFontFamily === family}
                        onClick={() =>
                          updatePrefs((prev) => ({
                            ...prev,
                            epubFontFamily: family,
                          }))
                        }
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                </div>

                <div className="dogear-reader__panel-section">
                  <span className="dogear-tag">Font size</span>
                  <div className="dogear-reader__btn-group">
                    <Button
                      variant="secondary"
                      aria-label="Decrease font size"
                      onClick={() =>
                        updatePrefs((prev) => ({
                          ...prev,
                          epubFontSize: Math.max(16, prev.epubFontSize - 2),
                        }))
                      }
                    >
                      −
                    </Button>
                    <span className="dogear-tag">{prefs.epubFontSize} px</span>
                    <Button
                      variant="secondary"
                      aria-label="Increase font size"
                      onClick={() =>
                        updatePrefs((prev) => ({
                          ...prev,
                          epubFontSize: Math.min(40, prev.epubFontSize + 2),
                        }))
                      }
                    >
                      ＋
                    </Button>
                  </div>
                </div>

                <div className="dogear-reader__panel-section">
                  <span className="dogear-tag">Line spacing</span>
                  <div className="dogear-reader__btn-group">
                    {[
                      [1.4, 'Compact'],
                      [1.7, 'Balanced'],
                      [2.0, 'Relaxed'],
                    ].map(([lh, label]) => (
                      <Button
                        key={String(lh)}
                        variant={
                          prefs.epubLineHeight === lh ? 'primary' : 'secondary'
                        }
                        aria-pressed={prefs.epubLineHeight === lh}
                        onClick={() =>
                          updatePrefs((prev) => ({
                            ...prev,
                            epubLineHeight: Number(lh),
                          }))
                        }
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                </div>

                <div className="dogear-reader__panel-section">
                  <span className="dogear-tag">Margins &amp; alignment</span>
                  <div className="dogear-reader__btn-group">
                    {[
                      [16, 'Narrow'],
                      [32, 'Medium'],
                      [48, 'Wide'],
                    ].map(([mg, label]) => (
                      <Button
                        key={String(mg)}
                        variant={
                          prefs.epubMargin === mg ? 'primary' : 'secondary'
                        }
                        aria-pressed={prefs.epubMargin === mg}
                        onClick={() =>
                          updatePrefs((prev) => ({
                            ...prev,
                            epubMargin: Number(mg),
                          }))
                        }
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                  <div className="dogear-reader__btn-group">
                    {(
                      [
                        ['left', 'Left'],
                        ['justify', 'Justify'],
                      ] as Array<[EpubTextAlign, string]>
                    ).map(([align, label]) => (
                      <Button
                        key={align}
                        variant={
                          prefs.epubTextAlign === align
                            ? 'primary'
                            : 'secondary'
                        }
                        aria-pressed={prefs.epubTextAlign === align}
                        onClick={() =>
                          updatePrefs((prev) => ({
                            ...prev,
                            epubTextAlign: align,
                          }))
                        }
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                </div>
              </>
            ) : (
              <div className="dogear-reader__panel-section">
                <span className="dogear-tag">Zoom &amp; rotation</span>
                <div className="dogear-reader__btn-group">
                  {(
                    [
                      ['fit-width', 'Fit width'],
                      ['fit-page', 'Fit page'],
                    ] as Array<[PdfZoomMode, string]>
                  ).map(([mode, label]) => (
                    <Button
                      key={mode}
                      variant={
                        prefs.pdfZoomMode === mode ? 'primary' : 'secondary'
                      }
                      aria-pressed={prefs.pdfZoomMode === mode}
                      onClick={() =>
                        updatePrefs((prev) => ({ ...prev, pdfZoomMode: mode }))
                      }
                    >
                      {label}
                    </Button>
                  ))}
                </div>
                <div className="dogear-reader__btn-group">
                  <Button
                    variant="secondary"
                    aria-label="Zoom out"
                    onClick={() =>
                      updatePrefs((prev) => ({
                        ...prev,
                        pdfZoomMode: 'custom',
                        pdfZoomScale: Math.max(
                          0.5,
                          Number((prev.pdfZoomScale - 0.15).toFixed(2)),
                        ),
                      }))
                    }
                  >
                    −
                  </Button>
                  <span className="dogear-tag">
                    {prefs.pdfZoomMode === 'custom'
                      ? `${zoomPercent}%`
                      : prefs.pdfZoomMode}
                  </span>
                  <Button
                    variant="secondary"
                    aria-label="Zoom in"
                    onClick={() =>
                      updatePrefs((prev) => ({
                        ...prev,
                        pdfZoomMode: 'custom',
                        pdfZoomScale: Math.min(
                          2.5,
                          Number((prev.pdfZoomScale + 0.15).toFixed(2)),
                        ),
                      }))
                    }
                  >
                    ＋
                  </Button>
                  <Button variant="secondary" onClick={rotatePage}>
                    Rotate 90° ({prefs.pdfRotation}°)
                  </Button>
                </div>
              </div>
            )}

            {openPanel === 'more' ? (
              <div className="dogear-reader__panel-section">
                <div className="dogear-reader__btn-group">
                  <Button
                    variant="secondary"
                    aria-pressed={isFullscreen}
                    onClick={() => void handleToggleFullscreen()}
                  >
                    {isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => setOpenPanel('search')}
                  >
                    Search
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => setOpenPanel('notebook')}
                  >
                    Notebook ({readerHighlights.length + readerBookmarks.length})
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setConfirmingReset(false);
                      setOpenPanel('progress');
                    }}
                  >
                    Progress actions
                  </Button>
                </div>
              </div>
            ) : null}

            {!isEpub && metrics.hasTextLayer === false ? (
              <p className="dogear-reader__scan-notice" role="note">
                Image-only page detected: text selection and search are
                unavailable on scanned pages.
              </p>
            ) : null}

            <p className="dogear-reader__telemetry">
              Transferred: {formatBytes(metrics.bytesTransferred)}
              {metrics.firstPageRenderedMs !== null
                ? ` · First page: ${metrics.firstPageRenderedMs} ms`
                : ''}
            </p>
          </aside>
        ) : null}

        {/* Secondary panel: In-book search */}
        {openPanel === 'search' ? (
          <SearchPanel
            isEpub={isEpub}
            searchAvailable={isSearchAvailable}
            query={searchInBookQuery}
            hits={searchHits}
            nextCursor={searchNextCursor}
            isSearching={isSearchingBook}
            isLoadingMore={isLoadingMoreSearch}
            searchError={inBookSearchError}
            hasSearched={hasSearchedBook}
            lastLatencyMs={searchLatencyMs}
            selectedCandidateIndex={selectedCandidateIndex}
            occurrenceIndex={searchOccurrenceIndex}
            resolutionReport={searchResolutionReport}
            onClose={() => setOpenPanel(null)}
            onSubmitSearch={(q) => void runInBookSearch(q)}
            onSelectCandidate={(idx) => selectSearchCandidate(idx)}
            onNextMatch={() => void goToNextSearchMatch()}
            onPrevMatch={goToPrevSearchMatch}
            onLoadMore={() => void loadMoreSearchResults()}
            onClearSearch={clearInBookSearch}
          />
        ) : null}

        {/* Secondary panel: Notebook (Highlights & Bookmarks) */}
        {openPanel === 'notebook' ? (
          <NotebookPanel
            currentLocation={location}
            highlights={notebookHighlights}
            highlightsNextCursor={highlightsNextCursor}
            isLoadingHighlights={isLoadingHighlights}
            highlightsError={highlightsError}
            bookmarks={bookmarks}
            bookmarksNextCursor={bookmarksNextCursor}
            isLoadingBookmarks={isLoadingBookmarks}
            bookmarksError={bookmarksError}
            colorFilter={colorFilter}
            searchQuery={searchQuery}
            sortOrder={sortOrder}
            activeHighlightId={activeHighlightId}
            commentDrafts={commentDrafts}
            commentErrors={commentErrors}
            duplicateBookmark={duplicateBookmark}
            actionError={annotationsActionError}
            isMutating={isMutatingAnnotation}
            onClose={() => setOpenPanel(null)}
            onSelectHighlight={setActiveHighlightId}
            onSetCommentDraft={setCommentDraft}
            onSaveHighlightComment={(id, comment) =>
              void patchHighlightItem(id, { comment })
            }
            onRecolorHighlight={(id, color) => {
              updatePrefs((prev) => ({ ...prev, lastHighlightColor: color }));
              void patchHighlightItem(id, { color });
            }}
            onDeleteHighlight={(id) => void removeHighlightItem(id)}
            onJumpToHighlight={handleJumpToHighlight}
            onCreateBookmark={(name) => void addBookmarkAtLocation(location, name)}
            onRenameBookmark={(id, name) => void renameBookmarkItem(id, name)}
            onDeleteBookmark={(id) => void removeBookmarkItem(id)}
            onJumpToBookmark={handleJumpToBookmark}
            onApplyFilterSort={(next) => void applyFilterSort(next)}
            onLoadMoreHighlights={() => void loadMoreHighlights()}
            onLoadMoreBookmarks={() => void loadMoreBookmarks()}
          />
        ) : null}

        {/* Secondary panel: Reading progress & manual actions */}
        {openPanel === 'progress' ? (
          <aside
            className="dogear-card dogear-card--neutral dogear-reader__panel"
            aria-label="Reading progress and status"
          >
            <div className="dogear-reader__panel-header">
              <h2>Reading progress</h2>
              <button
                type="button"
                className="dogear-dialog__close"
                aria-label="Close reading progress"
                onClick={() => {
                  setConfirmingReset(false);
                  setOpenPanel(null);
                }}
              >
                ✕
              </button>
            </div>

            {progressError ? (
              <div className="dogear-inline-alert" role="alert">
                <p>{progressError}</p>
              </div>
            ) : null}

            <div className="dogear-reader__panel-section">
              <span className="dogear-tag">Current &amp; furthest</span>
              <p>
                Current: {Math.round(location?.progressPercent ?? progressState?.current_progress ?? 0)}%
                {' · '}
                Furthest reached:{' '}
                {Math.round(
                  Math.max(
                    progressState?.furthest_progress ?? 0,
                    book?.furthest_progress ?? 0,
                  ),
                )}
                %
              </p>
              <p className="dogear-tag">
                Status:{' '}
                {progressState?.is_completed ? 'Completed' : 'In progress'}
                {progressLoaded ? ` · Version v${progressState?.version ?? 0}` : ''}
              </p>
            </div>

            <div className="dogear-reader__panel-section">
              <span className="dogear-tag">Book actions</span>
              <div className="dogear-reader__btn-group">
                {progressState?.is_completed ? (
                  <Button
                    variant="secondary"
                    disabled={isActionBusy || !progressLoaded}
                    onClick={() => void handleMarkUnread()}
                  >
                    Mark unread
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    disabled={isActionBusy || !progressLoaded}
                    onClick={() => void handleMarkCompleted()}
                  >
                    Mark completed
                  </Button>
                )}

                {!confirmingReset ? (
                  <Button
                    variant="secondary"
                    disabled={isActionBusy || !progressLoaded}
                    onClick={() => setConfirmingReset(true)}
                  >
                    Reset progress
                  </Button>
                ) : (
                  <div className="dogear-reader__reset-confirm">
                    <p>Reset progress and furthest reached to 0%?</p>
                    <div className="dogear-reader__btn-group">
                      <Button
                        variant="primary"
                        disabled={isActionBusy}
                        onClick={async () => {
                          setConfirmingReset(false);
                          await handleResetProgress();
                        }}
                      >
                        Confirm reset
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={isActionBusy}
                        onClick={() => setConfirmingReset(false)}
                      >
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </aside>
        ) : null}
      </div>

      {/* Footer navigation & slider preview */}
      <footer
        className={`dogear-card dogear-card--neutral dogear-reader__footer ${
          controlsVisible || openPanel || isFocusInsideChrome
            ? ''
            : 'dogear-reader__chrome--hidden'
        }`}
        onFocusCapture={() => setIsFocusInsideChrome(true)}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            setIsFocusInsideChrome(false);
          }
        }}
      >
        <div className="dogear-reader__footer-row">
          <Button
            variant="secondary"
            disabled={
              isEpub
                ? !location || (location.kind === 'epub' && location.spineIndex <= 0 && location.pageIndex <= 0)
                : currentPageIndex <= 0
            }
            onClick={() => adapterRef.current?.prev()}
          >
            ← Previous
          </Button>

          <div className="dogear-reader__status-text">
            {sliderPreview ? (
              <span className="dogear-tag" role="status">
                Preview: {sliderPreview.label} · {sliderPreview.progressPercent}%
                {sliderPreview.chapterTitle
                  ? ` · ${sliderPreview.chapterTitle}`
                  : ''}
              </span>
            ) : (
              <span className="dogear-tag">
                {location
                  ? `${location.label} · ${currentPercent}%`
                  : metrics.pageCount > 0
                    ? `Page ${currentPageIndex + 1} of ${metrics.pageCount} · ${currentPercent}%`
                    : 'Loading document…'}
              </span>
            )}
          </div>

          <Button
            variant="secondary"
            disabled={
              isEpub
                ? !location ||
                  (location.kind === 'epub' &&
                    location.progressPercent >= 100 &&
                    location.pageIndex >= location.pageCount - 1)
                : metrics.pageCount === 0 ||
                  currentPageIndex >= metrics.pageCount - 1
            }
            onClick={() => adapterRef.current?.next()}
          >
            Next →
          </Button>
        </div>

        <div className="dogear-reader__scrubber-row">
          <input
            type="range"
            min={0}
            max={100}
            step={1}
            aria-label="Preview and jump reading progress"
            className="dogear-reader__slider"
            value={displayedSliderValue}
            disabled={isEpub ? !location : metrics.pageCount <= 1}
            onChange={(event) => setScrubPercent(Number(event.target.value))}
            onMouseUp={commitSliderScrub}
            onTouchEnd={commitSliderScrub}
            onKeyUp={(event) => {
              if (event.key === 'Escape') {
                cancelSliderScrub();
              } else if (
                event.key === 'Enter' ||
                event.key === 'ArrowLeft' ||
                event.key === 'ArrowRight'
              ) {
                commitSliderScrub();
              }
            }}
            onBlur={cancelSliderScrub}
          />

          {!isEpub ? (
            <form
              className="dogear-reader__page-jump"
              onSubmit={handleDirectPageSubmit}
            >
              <input
                type="number"
                min={1}
                max={Math.max(1, metrics.pageCount)}
                aria-label="Go to page number"
                placeholder="Page"
                className="dogear-reader__page-input"
                value={pageJumpInput}
                disabled={metrics.pageCount <= 1}
                onChange={(event) => setPageJumpInput(event.target.value)}
              />
              <Button
                type="submit"
                variant="secondary"
                disabled={metrics.pageCount <= 1}
              >
                Go
              </Button>
            </form>
          ) : null}
        </div>
      </footer>
    </div>
  );
}
