import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../../lib/http';
import { searchBookContent } from './readerApi';
import type {
  ActiveSearchTarget,
  SearchBookHit,
  SearchResolutionReport,
} from './readerTypes';
import { normalizeClientSearchQuery } from './textMatch';

export interface UseInBookSearchOptions {
  bookId: string;
  canOpenContent: boolean;
  onNavigateCandidate: (hit: SearchBookHit) => void;
}

/**
 * Manages M9 scoped in-book search queries, paginated source-ordered candidates,
 * exact client occurrence stepping, and safe source fallback reporting.
 */
export function useInBookSearch({
  bookId,
  canOpenContent,
  onNavigateCandidate,
}: UseInBookSearchOptions) {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchBookHit[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [hasSearched, setHasSearched] = useState(false);
  const [lastLatencyMs, setLastLatencyMs] = useState<number | null>(null);
  const [selectedCandidateIndex, setSelectedCandidateIndex] = useState(-1);
  const [occurrenceIndex, setOccurrenceIndex] = useState(0);
  const [resolutionReport, setResolutionReport] =
    useState<SearchResolutionReport | null>(null);

  const searchSeqRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  const onNavigateRef = useRef(onNavigateCandidate);
  onNavigateRef.current = onNavigateCandidate;

  useEffect(() => {
    searchSeqRef.current += 1;
    searchAbortRef.current?.abort();
    setQuery('');
    setHits([]);
    setNextCursor(null);
    setIsSearching(false);
    setIsLoadingMore(false);
    setSearchError('');
    setHasSearched(false);
    setLastLatencyMs(null);
    setSelectedCandidateIndex(-1);
    setOccurrenceIndex(0);
    setResolutionReport(null);

    return () => {
      searchAbortRef.current?.abort();
    };
  }, [bookId]);

  const selectCandidate = useCallback(
    (idx: number, occIdx = 0, list: SearchBookHit[] = hits) => {
      if (idx < 0 || idx >= list.length) {
        return;
      }
      const hit = list[idx];
      setSelectedCandidateIndex(idx);
      setOccurrenceIndex(Math.max(0, occIdx));
      setResolutionReport(null);
      onNavigateRef.current(hit);
    },
    [hits],
  );

  const runSearch = useCallback(
    async (rawQuery: string) => {
      if (!canOpenContent) {
        return;
      }
      const normalized = normalizeClientSearchQuery(rawQuery);
      if (!normalized) {
        setSearchError('Enter search text to find inside this book.');
        return;
      }

      const seq = ++searchSeqRef.current;
      searchAbortRef.current?.abort();
      const controller = new AbortController();
      searchAbortRef.current = controller;

      setQuery(normalized);
      setIsSearching(true);
      setSearchError('');
      setHasSearched(false);
      setSelectedCandidateIndex(-1);
      setOccurrenceIndex(0);
      setResolutionReport(null);

      const startedAt = performance.now();
      try {
        const res = await searchBookContent(bookId, {
          q: normalized,
          limit: 30,
          signal: controller.signal,
        });
        if (controller.signal.aborted || seq !== searchSeqRef.current) {
          return;
        }
        const elapsed = Math.max(1, Math.round(performance.now() - startedAt));
        setLastLatencyMs(elapsed);
        setHits(res.items);
        setNextCursor(res.next_cursor);
        setHasSearched(true);
        if (res.items.length > 0) {
          selectCandidate(0, 0, res.items);
        }
      } catch (error: unknown) {
        if (controller.signal.aborted || seq !== searchSeqRef.current) {
          return;
        }
        setHits([]);
        setNextCursor(null);
        setSearchError(
          error instanceof ApiError
            ? error.message
            : 'Unable to search this book right now.',
        );
      } finally {
        if (seq === searchSeqRef.current) {
          setIsSearching(false);
        }
      }
    },
    [bookId, canOpenContent, selectCandidate],
  );

  const loadMoreResults = useCallback(async () => {
    if (!nextCursor || !query || isLoadingMore) {
      return;
    }
    const seq = searchSeqRef.current;
    setIsLoadingMore(true);
    try {
      const res = await searchBookContent(bookId, {
        q: query,
        cursor: nextCursor,
        limit: 30,
      });
      if (seq !== searchSeqRef.current) {
        return;
      }
      setHits((prev) => [...prev, ...res.items]);
      setNextCursor(res.next_cursor);
    } catch (error: unknown) {
      if (seq === searchSeqRef.current) {
        setSearchError(
          error instanceof ApiError
            ? error.message
            : 'Unable to load more search results.',
        );
      }
    } finally {
      if (seq === searchSeqRef.current) {
        setIsLoadingMore(false);
      }
    }
  }, [bookId, isLoadingMore, nextCursor, query]);

  const goToNextMatch = useCallback(async () => {
    if (hits.length === 0) {
      return;
    }
    if (
      resolutionReport?.resolved &&
      occurrenceIndex + 1 < resolutionReport.count
    ) {
      setOccurrenceIndex(occurrenceIndex + 1);
      return;
    }
    if (selectedCandidateIndex + 1 < hits.length) {
      selectCandidate(selectedCandidateIndex + 1, 0);
      return;
    }
    if (nextCursor && !isLoadingMore) {
      const currentLen = hits.length;
      await loadMoreResults();
      setHits((latest) => {
        if (latest.length > currentLen) {
          setSelectedCandidateIndex(currentLen);
          setOccurrenceIndex(0);
          setResolutionReport(null);
          onNavigateRef.current(latest[currentLen]);
        }
        return latest;
      });
    }
  }, [
    hits.length,
    isLoadingMore,
    loadMoreResults,
    nextCursor,
    occurrenceIndex,
    resolutionReport,
    selectCandidate,
    selectedCandidateIndex,
  ]);

  const goToPrevMatch = useCallback(() => {
    if (hits.length === 0) {
      return;
    }
    if (occurrenceIndex > 0) {
      setOccurrenceIndex(occurrenceIndex - 1);
      return;
    }
    if (selectedCandidateIndex > 0) {
      selectCandidate(selectedCandidateIndex - 1, 0);
    }
  }, [hits.length, occurrenceIndex, selectCandidate, selectedCandidateIndex]);

  const clearSearch = useCallback(() => {
    searchSeqRef.current += 1;
    searchAbortRef.current?.abort();
    setQuery('');
    setHits([]);
    setNextCursor(null);
    setSearchError('');
    setHasSearched(false);
    setLastLatencyMs(null);
    setSelectedCandidateIndex(-1);
    setOccurrenceIndex(0);
    setResolutionReport(null);
  }, []);

  const activeSearchTarget: ActiveSearchTarget | null = useMemo(() => {
    if (!query || selectedCandidateIndex < 0) {
      return null;
    }
    const hit = hits[selectedCandidateIndex];
    if (!hit) {
      return null;
    }
    return {
      query,
      position: hit.position,
      sourceReference: hit.source_reference,
      resourceId: hit.resource_id,
      occurrenceIndex,
    };
  }, [hits, occurrenceIndex, query, selectedCandidateIndex]);

  return {
    query,
    hits,
    nextCursor,
    isSearching,
    isLoadingMore,
    searchError,
    hasSearched,
    lastLatencyMs,
    selectedCandidateIndex,
    occurrenceIndex,
    resolutionReport,
    activeSearchTarget,
    setResolutionReport,
    runSearch,
    selectCandidate,
    goToNextMatch,
    goToPrevMatch,
    loadMoreResults,
    clearSearch,
  };
}
