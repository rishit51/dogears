import { useState, type FormEvent } from 'react';
import { Button } from '../../components/ui/Button';
import type { SearchBookHit, SearchResolutionReport } from './readerTypes';

export interface SearchPanelProps {
  isEpub: boolean;
  searchAvailable?: boolean;
  query: string;
  hits: SearchBookHit[];
  nextCursor: string | null;
  isSearching: boolean;
  isLoadingMore: boolean;
  searchError: string;
  hasSearched: boolean;
  lastLatencyMs: number | null;
  selectedCandidateIndex: number;
  occurrenceIndex: number;
  resolutionReport: SearchResolutionReport | null;
  onClose: () => void;
  onSubmitSearch: (rawQuery: string) => void;
  onSelectCandidate: (index: number) => void;
  onNextMatch: () => void;
  onPrevMatch: () => void;
  onLoadMore: () => void;
  onClearSearch: () => void;
}

/** Scoped in-book search drawer with candidate order, snippets, match stepping, and safe source fallback. */
export function SearchPanel({
  isEpub,
  searchAvailable = true,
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
  onClose,
  onSubmitSearch,
  onSelectCandidate,
  onNextMatch,
  onPrevMatch,
  onLoadMore,
  onClearSearch,
}: SearchPanelProps) {
  const [inputValue, setInputValue] = useState(query);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    onSubmitSearch(inputValue);
  };

  const canGoPrev =
    selectedCandidateIndex > 0 || (selectedCandidateIndex >= 0 && occurrenceIndex > 0);
  const canGoNext =
    selectedCandidateIndex >= 0 &&
    ((resolutionReport?.resolved &&
      occurrenceIndex + 1 < resolutionReport.count) ||
      selectedCandidateIndex + 1 < hits.length ||
      Boolean(nextCursor));

  return (
    <aside
      className="dogear-card dogear-card--neutral dogear-reader__panel dogear-search-panel"
      aria-label="Search in book"
    >
      <div className="dogear-reader__panel-header">
        <h2>Find in book</h2>
        <button
          type="button"
          className="dogear-dialog__close"
          aria-label="Close search"
          onClick={onClose}
        >
          ✕
        </button>
      </div>

      {!searchAvailable ? (
        <p className="dogear-reader__scan-notice" role="note">
          Search index is unavailable for this document (for example an
          image-only scan).
        </p>
      ) : null}

      <form
        className="dogear-notebook__search"
        aria-label="Search within this book"
        onSubmit={handleSubmit}
      >
        <input
          type="search"
          aria-label="Find text in book"
          placeholder="Search words or phrases…"
          className="dogear-field__input"
          value={inputValue}
          onChange={(event) => setInputValue(event.target.value)}
        />
        <Button type="submit" variant="primary" disabled={isSearching}>
          {isSearching ? 'Searching…' : 'Find'}
        </Button>
        {query || inputValue ? (
          <Button
            variant="secondary"
            onClick={() => {
              setInputValue('');
              onClearSearch();
            }}
          >
            Clear
          </Button>
        ) : null}
      </form>

      {searchError ? (
        <div className="dogear-inline-alert" role="alert">
          <p>{searchError}</p>
        </div>
      ) : null}

      {hasSearched ? (
        <div className="dogear-reader__panel-section">
          <div className="dogear-reader__btn-group">
            <span className="dogear-tag">
              {hits.length === 0
                ? 'No matches'
                : `${hits.length}${nextCursor ? '+' : ''} location${hits.length === 1 ? '' : 's'}`}
              {lastLatencyMs !== null ? ` · ${lastLatencyMs} ms` : ''}
            </span>
          </div>

          {hits.length > 0 ? (
            <div className="dogear-reader__btn-group">
              <Button
                variant="secondary"
                disabled={!canGoPrev}
                onClick={onPrevMatch}
              >
                Prev match
              </Button>
              <Button
                variant="secondary"
                disabled={!canGoNext}
                onClick={onNextMatch}
              >
                Next match
              </Button>
              {resolutionReport?.resolved ? (
                <span className="dogear-tag">
                  Match {(occurrenceIndex % resolutionReport.count) + 1} of{' '}
                  {resolutionReport.count} here
                </span>
              ) : null}
            </div>
          ) : null}

          {selectedCandidateIndex >= 0 &&
          resolutionReport &&
          !resolutionReport.resolved ? (
            <p className="dogear-reader__scan-notice" role="note">
              Exact phrase could not be highlighted on this{' '}
              {isEpub ? 'section' : 'page'}; navigated to source location.
            </p>
          ) : null}
        </div>
      ) : null}

      {hits.length > 0 ? (
        <ul className="dogear-notebook__list" aria-label="Search results">
          {hits.map((hit, idx) => {
            const isSelected = idx === selectedCandidateIndex;
            const locLabel = isEpub
              ? hit.source_reference || `Section ${hit.position + 1}`
              : `Page ${hit.position + 1}`;
            return (
              <li
                key={`${hit.position}-${hit.resource_id ?? 'pdf'}-${idx}`}
                className={`dogear-notebook__item ${
                  isSelected ? 'dogear-notebook__item--active' : ''
                }`}
              >
                <button
                  type="button"
                  className="dogear-notebook__jump-btn"
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => onSelectCandidate(idx)}
                >
                  <span className="dogear-tag">{locLabel}</span>
                  <span className="dogear-notebook__quote">{hit.snippet}</span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}

      {nextCursor ? (
        <Button
          variant="secondary"
          disabled={isLoadingMore}
          onClick={onLoadMore}
        >
          {isLoadingMore ? 'Loading…' : 'Load more results'}
        </Button>
      ) : null}
    </aside>
  );
}
