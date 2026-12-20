import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createBookmark,
  createHighlight,
  deleteBookmark,
  deleteHighlight,
  extractDuplicateBookmarkId,
  extractOverlapHighlightId,
  listBookmarks,
  listHighlights,
  updateBookmark,
  updateHighlight,
} from './annotationsApi';
import type {
  AnnotationSort,
  BookmarkItem,
  BookmarkPositionInput,
  HighlightAnchor,
  HighlightColor,
  HighlightItem,
  ReaderLocation,
} from './readerTypes';

export interface OverlapConflictNotice {
  existingHighlightId: string;
  draftComment: string;
}

export interface DuplicateBookmarkNotice {
  existingBookmarkId: string;
}

export function buildBookmarkInputFromLocation(
  loc: ReaderLocation | null,
): BookmarkPositionInput | null {
  if (!loc) {
    return null;
  }
  if (loc.kind === 'pdf') {
    return {
      kind: 'pdf',
      page_index: Math.max(0, Math.floor(loc.pageIndex)),
      offset_ratio: Number(Math.max(0, Math.min(1, loc.offsetRatio ?? 0)).toFixed(4)),
    };
  }
  return {
    kind: 'epub',
    spine_ref: loc.spineRef,
    anchor: loc.anchor,
    page_index: loc.pageIndex,
    page_count: loc.pageCount,
    spine_index: loc.spineIndex,
  };
}

export function doesBookmarkMatchLocation(
  bookmark: BookmarkItem,
  loc: ReaderLocation | null,
): boolean {
  if (!loc) {
    return false;
  }
  if (bookmark.position.kind === 'pdf' && loc.kind === 'pdf') {
    return bookmark.position.page_index === loc.pageIndex;
  }
  if (bookmark.position.kind === 'epub' && loc.kind === 'epub') {
    // The API canonicalizes resource IDs to archive paths inside v1 anchors.
    const canonical = (anchor: string) => {
      const prefix = `v1:${loc.resourceId}:`;
      return loc.resourceId && anchor.startsWith(prefix)
        ? `v1:${loc.spineRef}:${anchor.slice(prefix.length)}`
        : anchor;
    };
    return (
      (bookmark.position.spine_ref === loc.spineRef ||
        bookmark.position.spine_ref === loc.resourceId) &&
      canonical(bookmark.position.anchor) === canonical(loc.anchor)
    );
  }
  return false;
}

export interface UseAnnotationsOptions {
  bookId: string;
  canOpenContent: boolean;
}

/**
 * Manages M8 highlights, comments, overlap resolution, bookmarks, canonical duplicate
 * checks, draft preservation on save failure, and Notebook filtering/sorting.
 */
export function useAnnotations({
  bookId,
  canOpenContent,
}: UseAnnotationsOptions) {
  const [readerHighlights, setReaderHighlights] = useState<HighlightItem[]>([]);
  const [notebookHighlights, setNotebookHighlights] = useState<HighlightItem[]>(
    [],
  );
  const [highlightsNextCursor, setHighlightsNextCursor] = useState<
    string | null
  >(null);
  const [isLoadingHighlights, setIsLoadingHighlights] = useState(false);
  const [highlightsError, setHighlightsError] = useState('');

  const [readerBookmarks, setReaderBookmarks] = useState<BookmarkItem[]>([]);
  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [bookmarksNextCursor, setBookmarksNextCursor] = useState<string | null>(
    null,
  );
  const [isLoadingBookmarks, setIsLoadingBookmarks] = useState(false);
  const [bookmarksError, setBookmarksError] = useState('');

  // Notebook filter & sort state
  const [colorFilter, setColorFilter] = useState<HighlightColor | ''>('');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortOrder, setSortOrder] = useState<AnnotationSort>('created_desc');

  // Active highlight & draft comment persistence across failures
  const [activeHighlightId, setActiveHighlightId] = useState<string | null>(
    null,
  );
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>(
    {},
  );
  const [commentErrors, setCommentErrors] = useState<Record<string, string>>(
    {},
  );
  const [overlapConflict, setOverlapConflict] =
    useState<OverlapConflictNotice | null>(null);
  const [duplicateBookmark, setDuplicateBookmark] =
    useState<DuplicateBookmarkNotice | null>(null);
  const [actionError, setActionError] = useState('');
  const [isMutating, setIsMutating] = useState(false);

  const highlightQuerySeqRef = useRef(0);
  const bookmarkQuerySeqRef = useRef(0);
  const highlightAbortRef = useRef<AbortController | null>(null);
  const bookmarkAbortRef = useRef<AbortController | null>(null);
  const loadEpochRef = useRef(0);

  // Initial independent load draining all pages for canonical overlays & bookmark lookup
  useEffect(() => {
    const epoch = ++loadEpochRef.current;
    highlightQuerySeqRef.current = epoch;
    bookmarkQuerySeqRef.current = epoch;
    highlightAbortRef.current?.abort();
    bookmarkAbortRef.current?.abort();

    setReaderHighlights([]);
    setNotebookHighlights([]);
    setHighlightsNextCursor(null);
    setReaderBookmarks([]);
    setBookmarks([]);
    setBookmarksNextCursor(null);
    setHighlightsError('');
    setBookmarksError('');
    setOverlapConflict(null);
    setDuplicateBookmark(null);
    setActionError('');
    setActiveHighlightId(null);
    setCommentDrafts({});
    setCommentErrors({});

    if (!canOpenContent) {
      return;
    }

    const controller = new AbortController();

    async function loadAllCanonicalHighlights() {
      const accumulated: HighlightItem[] = [];
      const seenIds = new Set<string>();
      let cursor: string | null = null;

      for (let pageIdx = 0; pageIdx < 100; pageIdx += 1) {
        const res = await listHighlights(bookId, {
          sort: 'created_desc',
          cursor,
          limit: 100,
          signal: controller.signal,
        });
        if (controller.signal.aborted || epoch !== loadEpochRef.current) {
          return;
        }
        for (const item of res.items) {
          if (!seenIds.has(item.id)) {
            seenIds.add(item.id);
            accumulated.push(item);
          }
        }
        if (pageIdx === 0 && highlightQuerySeqRef.current === epoch) {
          setNotebookHighlights(res.items);
          setHighlightsNextCursor(res.next_cursor);
        }
        setReaderHighlights([...accumulated]);
        if (!res.next_cursor) {
          break;
        }
        cursor = res.next_cursor;
      }
    }

    async function loadAllCanonicalBookmarks() {
      const accumulated: BookmarkItem[] = [];
      const seenIds = new Set<string>();
      let cursor: string | null = null;

      for (let pageIdx = 0; pageIdx < 100; pageIdx += 1) {
        const res = await listBookmarks(bookId, {
          sort: 'created_desc',
          cursor,
          limit: 100,
          signal: controller.signal,
        });
        if (controller.signal.aborted || epoch !== loadEpochRef.current) {
          return;
        }
        for (const item of res.items) {
          if (!seenIds.has(item.id)) {
            seenIds.add(item.id);
            accumulated.push(item);
          }
        }
        if (pageIdx === 0 && bookmarkQuerySeqRef.current === epoch) {
          setBookmarks(res.items);
          setBookmarksNextCursor(res.next_cursor);
        }
        setReaderBookmarks([...accumulated]);
        if (!res.next_cursor) {
          break;
        }
        cursor = res.next_cursor;
      }
    }

    loadAllCanonicalHighlights().catch((error: unknown) => {
      if (!controller.signal.aborted && epoch === loadEpochRef.current) {
        setHighlightsError(
          error instanceof Error
            ? error.message
            : 'Unable to load highlights.',
        );
      }
    });

    loadAllCanonicalBookmarks().catch((error: unknown) => {
      if (!controller.signal.aborted && epoch === loadEpochRef.current) {
        setBookmarksError(
          error instanceof Error
            ? error.message
            : 'Unable to load bookmarks.',
        );
      }
    });

    return () => {
      controller.abort();
      highlightAbortRef.current?.abort();
      bookmarkAbortRef.current?.abort();
    };
  }, [bookId, canOpenContent]);

  // Reload filtered Notebook highlights cleanly without overwriting canonical readerHighlights
  const refreshNotebookHighlights = useCallback(
    async ({
      color = colorFilter,
      q = searchQuery,
      sort = sortOrder,
    }: {
      color?: HighlightColor | '';
      q?: string;
      sort?: AnnotationSort;
    } = {}) => {
      if (!canOpenContent) {
        return;
      }
      const epoch = loadEpochRef.current;
      const seq = ++highlightQuerySeqRef.current;
      highlightAbortRef.current?.abort();
      const controller = new AbortController();
      highlightAbortRef.current = controller;

      setIsLoadingHighlights(true);
      setHighlightsError('');
      try {
        const res = await listHighlights(bookId, {
          color: color || undefined,
          q,
          sort,
          limit: 100,
          signal: controller.signal,
        });
        if (
          controller.signal.aborted ||
          epoch !== loadEpochRef.current ||
          seq !== highlightQuerySeqRef.current
        ) {
          return;
        }
        setNotebookHighlights(res.items);
        setHighlightsNextCursor(res.next_cursor);
      } catch (error: unknown) {
        if (
          !controller.signal.aborted &&
          epoch === loadEpochRef.current &&
          seq === highlightQuerySeqRef.current
        ) {
          setHighlightsError(
            error instanceof Error
              ? error.message
              : 'Unable to load highlights.',
          );
        }
      } finally {
        if (
          epoch === loadEpochRef.current &&
          seq === highlightQuerySeqRef.current
        ) {
          setIsLoadingHighlights(false);
        }
      }
    },
    [bookId, canOpenContent, colorFilter, searchQuery, sortOrder],
  );

  const loadMoreHighlights = useCallback(async () => {
    if (!highlightsNextCursor || isLoadingHighlights) {
      return;
    }
    const epoch = loadEpochRef.current;
    const seq = highlightQuerySeqRef.current;
    setIsLoadingHighlights(true);
    try {
      const res = await listHighlights(bookId, {
        color: colorFilter || undefined,
        q: searchQuery,
        sort: sortOrder,
        cursor: highlightsNextCursor,
        limit: 100,
      });
      if (
        epoch !== loadEpochRef.current ||
        seq !== highlightQuerySeqRef.current
      ) {
        return;
      }
      setNotebookHighlights((prev) => {
        const seen = new Set(prev.map((h) => h.id));
        return [...prev, ...res.items.filter((h) => !seen.has(h.id))];
      });
      setHighlightsNextCursor(res.next_cursor);
    } catch (error: unknown) {
      if (
        epoch === loadEpochRef.current &&
        seq === highlightQuerySeqRef.current
      ) {
        setHighlightsError(
          error instanceof Error ? error.message : 'Unable to load more highlights.',
        );
      }
    } finally {
      if (
        epoch === loadEpochRef.current &&
        seq === highlightQuerySeqRef.current
      ) {
        setIsLoadingHighlights(false);
      }
    }
  }, [
    bookId,
    colorFilter,
    highlightsNextCursor,
    isLoadingHighlights,
    searchQuery,
    sortOrder,
  ]);

  const refreshBookmarks = useCallback(
    async ({
      q = searchQuery,
      sort = sortOrder,
    }: { q?: string; sort?: AnnotationSort } = {}) => {
      if (!canOpenContent) {
        return;
      }
      const epoch = loadEpochRef.current;
      const seq = ++bookmarkQuerySeqRef.current;
      bookmarkAbortRef.current?.abort();
      const controller = new AbortController();
      bookmarkAbortRef.current = controller;

      setIsLoadingBookmarks(true);
      setBookmarksError('');
      try {
        const res = await listBookmarks(bookId, {
          q,
          sort,
          limit: 100,
          signal: controller.signal,
        });
        if (
          controller.signal.aborted ||
          epoch !== loadEpochRef.current ||
          seq !== bookmarkQuerySeqRef.current
        ) {
          return;
        }
        setBookmarks(res.items);
        setBookmarksNextCursor(res.next_cursor);
      } catch (error: unknown) {
        if (
          !controller.signal.aborted &&
          epoch === loadEpochRef.current &&
          seq === bookmarkQuerySeqRef.current
        ) {
          setBookmarksError(
            error instanceof Error
              ? error.message
              : 'Unable to load bookmarks.',
          );
        }
      } finally {
        if (
          epoch === loadEpochRef.current &&
          seq === bookmarkQuerySeqRef.current
        ) {
          setIsLoadingBookmarks(false);
        }
      }
    },
    [bookId, canOpenContent, searchQuery, sortOrder],
  );

  const loadMoreBookmarks = useCallback(async () => {
    if (!bookmarksNextCursor || isLoadingBookmarks) {
      return;
    }
    const epoch = loadEpochRef.current;
    const seq = bookmarkQuerySeqRef.current;
    setIsLoadingBookmarks(true);
    try {
      const res = await listBookmarks(bookId, {
        q: searchQuery,
        sort: sortOrder,
        cursor: bookmarksNextCursor,
        limit: 100,
      });
      if (
        epoch !== loadEpochRef.current ||
        seq !== bookmarkQuerySeqRef.current
      ) {
        return;
      }
      setBookmarks((prev) => {
        const seen = new Set(prev.map((b) => b.id));
        return [...prev, ...res.items.filter((b) => !seen.has(b.id))];
      });
      setBookmarksNextCursor(res.next_cursor);
    } catch (error: unknown) {
      if (
        epoch === loadEpochRef.current &&
        seq === bookmarkQuerySeqRef.current
      ) {
        setBookmarksError(
          error instanceof Error ? error.message : 'Unable to load more bookmarks.',
        );
      }
    } finally {
      if (
        epoch === loadEpochRef.current &&
        seq === bookmarkQuerySeqRef.current
      ) {
        setIsLoadingBookmarks(false);
      }
    }
  }, [
    bookId,
    bookmarksNextCursor,
    isLoadingBookmarks,
    searchQuery,
    sortOrder,
  ]);

  const applyFilterSort = useCallback(
    async (next: {
      color?: HighlightColor | '';
      q?: string;
      sort?: AnnotationSort;
    }) => {
      const nextColor = next.color !== undefined ? next.color : colorFilter;
      const nextQ = next.q !== undefined ? next.q : searchQuery;
      const nextSort = next.sort !== undefined ? next.sort : sortOrder;
      setColorFilter(nextColor);
      setSearchQuery(nextQ);
      setSortOrder(nextSort);
      await Promise.all([
        refreshNotebookHighlights({
          color: nextColor,
          q: nextQ,
          sort: nextSort,
        }),
        refreshBookmarks({ q: nextQ, sort: nextSort }),
      ]);
    },
    [colorFilter, refreshBookmarks, refreshNotebookHighlights, searchQuery, sortOrder],
  );

  const insertOrReplaceHighlight = useCallback(
    (item: HighlightItem) => {
      const upsert = (list: HighlightItem[]) => {
        const idx = list.findIndex((x) => x.id === item.id);
        if (idx >= 0) {
          const copy = [...list];
          copy[idx] = item;
          return copy;
        }
        return sortOrder === 'created_asc' ? [...list, item] : [item, ...list];
      };
      setReaderHighlights((prev) => upsert(prev));
      setNotebookHighlights((prev) => {
        const matchesColor = !colorFilter || item.color === colorFilter;
        const qNorm = searchQuery.trim().toLowerCase();
        const matchesText =
          !qNorm ||
          item.selected_text.toLowerCase().includes(qNorm) ||
          (item.comment ?? '').toLowerCase().includes(qNorm);
        if (!matchesColor || !matchesText) {
          return prev.filter((x) => x.id !== item.id);
        }
        return upsert(prev);
      });
    },
    [colorFilter, searchQuery, sortOrder],
  );

  const addHighlight = useCallback(
    async (payload: {
      selected_text: string;
      anchor: HighlightAnchor;
      color: HighlightColor;
      comment?: string | null;
    }): Promise<HighlightItem | null> => {
      setIsMutating(true);
      setActionError('');
      setOverlapConflict(null);
      try {
        const created = await createHighlight(bookId, payload);
        insertOrReplaceHighlight(created);
        setActiveHighlightId(created.id);
        return created;
      } catch (error: unknown) {
        const existingId = extractOverlapHighlightId(error);
        if (existingId) {
          setOverlapConflict({
            existingHighlightId: existingId,
            draftComment: payload.comment ?? '',
          });
          setActiveHighlightId(existingId);
          setActionError(
            'This selection overlaps an existing highlight. Edit the existing highlight instead.',
          );
          if (!readerHighlights.some((h) => h.id === existingId)) {
            void refreshNotebookHighlights({ color: '', q: '' });
          }
          return null;
        }
        setActionError(
          error instanceof Error ? error.message : 'Unable to save highlight.',
        );
        return null;
      } finally {
        setIsMutating(false);
      }
    },
    [
      bookId,
      insertOrReplaceHighlight,
      readerHighlights,
      refreshNotebookHighlights,
    ],
  );

  const patchHighlightItem = useCallback(
    async (
      highlightId: string,
      payload: { color?: HighlightColor; comment?: string | null },
    ): Promise<HighlightItem | null> => {
      setIsMutating(true);
      setActionError('');
      setCommentErrors((prev) => {
        const next = { ...prev };
        delete next[highlightId];
        return next;
      });
      try {
        const updated = await updateHighlight(bookId, highlightId, payload);
        insertOrReplaceHighlight(updated);
        if ('comment' in payload) {
          setCommentDrafts((prev) => {
            const next = { ...prev };
            delete next[highlightId];
            return next;
          });
        }
        return updated;
      } catch (error: unknown) {
        const msg =
          error instanceof Error ? error.message : 'Unable to update highlight.';
        // Preserve comment draft in commentDrafts so user text is never lost on failure
        setCommentErrors((prev) => ({ ...prev, [highlightId]: msg }));
        if (!('comment' in payload)) {
          setActionError(msg);
        }
        return null;
      } finally {
        setIsMutating(false);
      }
    },
    [bookId, insertOrReplaceHighlight],
  );

  const removeHighlightItem = useCallback(
    async (highlightId: string): Promise<boolean> => {
      setIsMutating(true);
      setActionError('');
      try {
        await deleteHighlight(bookId, highlightId);
        setReaderHighlights((prev) => prev.filter((h) => h.id !== highlightId));
        setNotebookHighlights((prev) => prev.filter((h) => h.id !== highlightId));
        setCommentDrafts((prev) => {
          const next = { ...prev };
          delete next[highlightId];
          return next;
        });
        setCommentErrors((prev) => {
          const next = { ...prev };
          delete next[highlightId];
          return next;
        });
        if (activeHighlightId === highlightId) {
          setActiveHighlightId(null);
        }
        return true;
      } catch (error: unknown) {
        setActionError(
          error instanceof Error ? error.message : 'Unable to delete highlight.',
        );
        return false;
      } finally {
        setIsMutating(false);
      }
    },
    [activeHighlightId, bookId],
  );

  const upsertCanonicalBookmark = useCallback(
    (item: BookmarkItem) => {
      const upsert = (list: BookmarkItem[]) => {
        const idx = list.findIndex((b) => b.id === item.id);
        if (idx >= 0) {
          const copy = [...list];
          copy[idx] = item;
          return copy;
        }
        return sortOrder === 'created_asc' ? [...list, item] : [item, ...list];
      };
      setReaderBookmarks((prev) => upsert(prev));
      setBookmarks((prev) => {
        const qNorm = searchQuery.trim().toLowerCase();
        if (qNorm && !(item.name ?? '').toLowerCase().includes(qNorm)) {
          return prev.filter((b) => b.id !== item.id);
        }
        return upsert(prev);
      });
    },
    [searchQuery, sortOrder],
  );

  const addBookmarkAtLocation = useCallback(
    async (
      loc: ReaderLocation | null,
      name?: string | null,
    ): Promise<BookmarkItem | null> => {
      const position = buildBookmarkInputFromLocation(loc);
      if (!position) {
        return null;
      }
      setIsMutating(true);
      setActionError('');
      setDuplicateBookmark(null);
      try {
        const created = await createBookmark(bookId, {
          position,
          name: name?.trim() ? name.trim() : null,
        });
        upsertCanonicalBookmark(created);
        return created;
      } catch (error: unknown) {
        const existingId = extractDuplicateBookmarkId(error);
        if (existingId) {
          setDuplicateBookmark({ existingBookmarkId: existingId });
          setActionError('A bookmark already exists at this location.');
          if (!readerBookmarks.some((b) => b.id === existingId)) {
            void refreshBookmarks({ q: '' });
          }
          return null;
        }
        setActionError(
          error instanceof Error ? error.message : 'Unable to save bookmark.',
        );
        return null;
      } finally {
        setIsMutating(false);
      }
    },
    [bookId, readerBookmarks, refreshBookmarks, upsertCanonicalBookmark],
  );

  const renameBookmarkItem = useCallback(
    async (bookmarkId: string, name: string | null): Promise<BookmarkItem | null> => {
      setIsMutating(true);
      setActionError('');
      try {
        const updated = await updateBookmark(bookId, bookmarkId, { name });
        upsertCanonicalBookmark(updated);
        return updated;
      } catch (error: unknown) {
        setActionError(
          error instanceof Error ? error.message : 'Unable to rename bookmark.',
        );
        return null;
      } finally {
        setIsMutating(false);
      }
    },
    [bookId, upsertCanonicalBookmark],
  );

  const removeBookmarkItem = useCallback(
    async (bookmarkId: string): Promise<boolean> => {
      setIsMutating(true);
      setActionError('');
      try {
        await deleteBookmark(bookId, bookmarkId);
        setReaderBookmarks((prev) => prev.filter((b) => b.id !== bookmarkId));
        setBookmarks((prev) => prev.filter((b) => b.id !== bookmarkId));
        if (duplicateBookmark?.existingBookmarkId === bookmarkId) {
          setDuplicateBookmark(null);
        }
        return true;
      } catch (error: unknown) {
        setActionError(
          error instanceof Error ? error.message : 'Unable to delete bookmark.',
        );
        return false;
      } finally {
        setIsMutating(false);
      }
    },
    [bookId, duplicateBookmark?.existingBookmarkId],
  );

  const activeHighlight = useMemo(
    () =>
      readerHighlights.find((h) => h.id === activeHighlightId) ??
      notebookHighlights.find((h) => h.id === activeHighlightId) ??
      null,
    [activeHighlightId, notebookHighlights, readerHighlights],
  );

  return {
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
    activeHighlight,
    commentDrafts,
    commentErrors,
    overlapConflict,
    duplicateBookmark,
    actionError,
    isMutating,
    setActiveHighlightId,
    setCommentDraft: (highlightId: string, text: string) =>
      setCommentDrafts((prev) => ({ ...prev, [highlightId]: text })),
    clearCommentDraft: (highlightId: string) =>
      setCommentDrafts((prev) => {
        const next = { ...prev };
        delete next[highlightId];
        return next;
      }),
    clearOverlapConflict: () => setOverlapConflict(null),
    clearDuplicateBookmark: () => setDuplicateBookmark(null),
    applyFilterSort,
    loadMoreHighlights,
    loadMoreBookmarks,
    addHighlight,
    patchHighlightItem,
    removeHighlightItem,
    addBookmarkAtLocation,
    renameBookmarkItem,
    removeBookmarkItem,
  };
}
