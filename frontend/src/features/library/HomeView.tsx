import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import catIllustration from '../../assets/dogear-cat.png';
import { Button } from '../../components/ui/Button';
import { ApiError } from '../../lib/http';
import { useAuth } from '../auth/AuthProvider';
import { BookCover } from './BookCover';
import { BookDetailsDialog } from './BookDetailsDialog';
import { LibraryBrowser } from './LibraryBrowser';
import {
  getTrashDaysRemaining,
  isBookReadable,
  listAllFolders,
  listBooks,
  restoreBook,
  type BookSummary,
  type FolderItem,
} from './libraryApi';
import './LibraryViews.css';

export interface HomeViewProps {
  onOpenBook?: (book: BookSummary) => void;
}

/** Authenticated Home view pairing the approved pink banner, real Continue Reading panel, and library shelf. */
export function HomeView({ onOpenBook }: HomeViewProps = {}) {
  const { navigate } = useAuth();
  const [resumeBook, setResumeBook] = useState<BookSummary | null>(null);
  const [hasAnyBooks, setHasAnyBooks] = useState(false);
  const [folderMap, setFolderMap] = useState<Record<string, FolderItem>>({});
  const [isLoadingResume, setIsLoadingResume] = useState(true);
  const [resumeBookDialog, setResumeBookDialog] = useState<BookSummary | null>(
    null,
  );
  const [refreshTick, setRefreshTick] = useState(0);

  const loadResumeCandidate = useCallback(async (signal?: AbortSignal) => {
    setIsLoadingResume(true);
    try {
      const [resumePage, allFolders] = await Promise.all([
        listBooks({ sort: 'last_read', limit: 1, signal }),
        listAllFolders({ signal }),
      ]);
      if (signal?.aborted) {
        return;
      }

      const candidate =
        resumePage.items.find(
          (book) =>
            !book.deleted_at &&
            isBookReadable(book.processing_status) &&
            Boolean(book.last_read_at),
        ) ?? null;

      setResumeBook(candidate);
      if (candidate) {
        setHasAnyBooks(true);
      } else {
        const anyBookPage = await listBooks({ limit: 1, signal });
        if (!signal?.aborted) {
          setHasAnyBooks(anyBookPage.items.length > 0);
        }
      }

      const nextMap: Record<string, FolderItem> = {};
      for (const folder of allFolders) {
        nextMap[folder.id] = folder;
      }
      setFolderMap(nextMap);
    } catch {
      // LibraryBrowser below surfaces network/API errors with Retry.
    } finally {
      if (!signal?.aborted) {
        setIsLoadingResume(false);
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadResumeCandidate(controller.signal);
    return () => controller.abort();
  }, [loadResumeCandidate, refreshTick]);

  const resumePercent =
    typeof resumeBook?.current_progress === 'number'
      ? Math.round(resumeBook.current_progress)
      : typeof resumeBook?.furthest_progress === 'number'
        ? Math.round(resumeBook.furthest_progress)
        : 0;
  const furthestPercent =
    typeof resumeBook?.furthest_progress === 'number'
      ? Math.round(resumeBook.furthest_progress)
      : resumePercent;

  return (
    <div className="dogear-home">
      <div className="dogear-home__hero">
        <section
          className="dogear-card dogear-signin-banner"
          aria-label="Dogear home banner"
        >
          <div className="dogear-signin-banner__copy">
            <p className="dogear-tag">Personal library</p>
            <h1
              className="dogear-signin-banner__headline"
              aria-label="Happy reading!"
            >
              HAPPY <br />
              READING<span className="dogear-signin-banner__bang">!</span>
            </h1>
          </div>
          <div className="dogear-signin-banner__art">
            <img
              src={catIllustration}
              alt=""
              aria-hidden="true"
              className="dogear-signin-banner__img"
            />
          </div>
        </section>

        <section
          className="dogear-card dogear-resume-panel"
          aria-label="Continue reading"
        >
          <div className="dogear-resume-panel__top">
            <span className="dogear-tag">Continue reading</span>
            <span aria-hidden="true">✦</span>
          </div>

          {isLoadingResume ? (
            <div className="dogear-resume-panel__body">
              <p className="dogear-resume-panel__copy" role="status">
                Checking recent reading…
              </p>
            </div>
          ) : resumeBook ? (
            <>
              <div className="dogear-resume-panel__body">
                <h2 className="dogear-resume-panel__title">
                  {resumeBook.title}
                </h2>
                <p className="dogear-resume-panel__copy">
                  {resumeBook.author || resumeBook.original_filename}
                </p>
              </div>
              <div>
                <div className="dogear-resume-panel__progress-meta">
                  <span className="dogear-tag">
                    {resumeBook.is_completed ? 'Finished' : 'Resume at'}
                  </span>
                  <span className="dogear-tag">{resumePercent}%</span>
                </div>
                <div className="dogear-progress-track" aria-hidden="true">
                  <div
                    className="dogear-progress-track__fill"
                    style={{ width: `${Math.min(100, Math.max(0, resumePercent))}%` }}
                  />
                </div>
                {furthestPercent !== resumePercent ? (
                  <p className="dogear-resume-panel__furthest">
                    Furthest reached: {furthestPercent}%
                  </p>
                ) : null}
              </div>
              <div className="dogear-resume-panel__actions">
                <Button
                  variant="cream"
                  onClick={() => {
                    const fmt = resumeBook.format.toUpperCase();
                    if (onOpenBook && (fmt === 'PDF' || fmt === 'EPUB')) {
                      onOpenBook(resumeBook);
                    } else {
                      setResumeBookDialog(resumeBook);
                    }
                  }}
                >
                  Resume reading ↗
                </Button>
              </div>
            </>
          ) : hasAnyBooks ? (
            <>
              <div className="dogear-resume-panel__body">
                <h2 className="dogear-resume-panel__title">
                  Pick a book to begin
                </h2>
                <p className="dogear-resume-panel__copy">
                  Select any book on your shelves below to view its details.
                </p>
              </div>
              <div className="dogear-resume-panel__actions">
                <Button variant="cream" onClick={() => navigate('/library')}>
                  Open library
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="dogear-resume-panel__body">
                <h2 className="dogear-resume-panel__title">
                  Ready when you are
                </h2>
                <p className="dogear-resume-panel__copy">
                  Your private library has no books yet. Upload a PDF or EPUB to
                  get started.
                </p>
              </div>
              <div className="dogear-resume-panel__actions">
                <Button variant="cream" onClick={() => navigate('/library')}>
                  Open library
                </Button>
              </div>
            </>
          )}
        </section>
      </div>

      <LibraryBrowser
        headingId="home-library-heading"
        onLibraryChanged={() => setRefreshTick((tick) => tick + 1)}
        onOpenBook={onOpenBook}
      />

      <BookDetailsDialog
        key={resumeBookDialog?.id}
        book={resumeBookDialog}
        knownFolders={folderMap}
        onOpenReader={
          onOpenBook
            ? (detail) => {
                setResumeBookDialog(null);
                onOpenBook(detail);
              }
            : undefined
        }
        onUpdated={() => {
          setResumeBookDialog(null);
          setRefreshTick((tick) => tick + 1);
        }}
        onRequestMove={() => {
          setResumeBookDialog(null);
          navigate('/library');
        }}
        onTrashed={() => {
          setResumeBookDialog(null);
          setRefreshTick((tick) => tick + 1);
        }}
        onClose={() => setResumeBookDialog(null)}
      />
    </div>
  );
}

/** Dedicated Library view without the Home hero banner. */
export function LibraryView({
  onOpenBook,
}: {
  onOpenBook?: (book: BookSummary) => void;
} = {}) {
  const { currentPath } = useAuth();
  const searchParams = useMemo(() => {
    const queryIndex = currentPath.indexOf('?');
    return new URLSearchParams(
      queryIndex >= 0 ? currentPath.slice(queryIndex + 1) : '',
    );
  }, [currentPath]);

  return (
    <LibraryBrowser
      initialFolderId={searchParams.get('folder')}
      initialQuery={searchParams.get('q') ?? ''}
      syncUrlQuery
      onOpenBook={onOpenBook}
    />
  );
}

/** Trash view preserving the Dogear shelf grid with Restore and 30-day retention countdown. */
export function TrashView() {
  const { navigate } = useAuth();
  const [books, setBooks] = useState<BookSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [statusMessage, setStatusMessage] = useState('');

  const trashGenerationRef = useRef(0);
  const trashLoadMoreAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setAppliedQuery(searchInput.trim());
    }, 180);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const loadTrash = useCallback(
    async (signal?: AbortSignal) => {
      trashGenerationRef.current += 1;
      const requestGeneration = trashGenerationRef.current;
      trashLoadMoreAbortRef.current?.abort();
      trashLoadMoreAbortRef.current = null;
      setIsLoadingMore(false);

      setIsLoading(true);
      setError('');
      try {
        const page = await listBooks({
          trashed: true,
          q: appliedQuery,
          signal,
        });
        if (signal?.aborted || requestGeneration !== trashGenerationRef.current) {
          return;
        }
        setBooks(page.items);
        setNextCursor(page.next_cursor);
      } catch (err) {
        if (signal?.aborted || requestGeneration !== trashGenerationRef.current) {
          return;
        }
        setError(
          err instanceof ApiError
            ? err.message
            : 'Unable to load trashed books right now.',
        );
      } finally {
        if (!signal?.aborted && requestGeneration === trashGenerationRef.current) {
          setIsLoading(false);
        }
      }
    },
    [appliedQuery],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadTrash(controller.signal);
    return () => {
      controller.abort();
      trashLoadMoreAbortRef.current?.abort();
    };
  }, [loadTrash]);

  const handleRestore = async (book: BookSummary) => {
    if (restoringId) {
      return;
    }
    setRestoringId(book.id);
    setError('');
    setStatusMessage('');
    try {
      await restoreBook(book.id);
      setBooks((prev) => prev.filter((item) => item.id !== book.id));
      setStatusMessage(
        `Restored "${book.title}" to its surviving folder or library root.`,
      );
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : `Unable to restore "${book.title}" right now.`,
      );
    } finally {
      setRestoringId(null);
    }
  };

  const handleLoadMore = async () => {
    if (!nextCursor || isLoadingMore) {
      return;
    }
    const requestGeneration = trashGenerationRef.current;
    trashLoadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    trashLoadMoreAbortRef.current = controller;

    setIsLoadingMore(true);
    setError('');
    try {
      const page = await listBooks({
        trashed: true,
        q: appliedQuery,
        cursor: nextCursor,
        signal: controller.signal,
      });
      if (
        controller.signal.aborted ||
        requestGeneration !== trashGenerationRef.current
      ) {
        return;
      }
      setBooks((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...page.items.filter((item) => !seen.has(item.id))];
      });
      setNextCursor(page.next_cursor);
    } catch (err) {
      if (
        controller.signal.aborted ||
        requestGeneration !== trashGenerationRef.current
      ) {
        return;
      }
      setError(
        err instanceof ApiError
          ? err.message
          : 'Unable to load more trashed books.',
      );
    } finally {
      if (
        !controller.signal.aborted &&
        requestGeneration === trashGenerationRef.current
      ) {
        setIsLoadingMore(false);
      }
    }
  };

  return (
    <section className="dogear-library" aria-labelledby="trash-heading">
      <div className="dogear-library__header">
        <div className="dogear-library__title-group">
          <p className="dogear-tag">30-day retention</p>
          <h1 id="trash-heading" className="dogear-section-heading">
            TRASH
          </h1>
        </div>
        <Button variant="secondary" onClick={() => navigate('/library')}>
          Back to library
        </Button>
      </div>

      <div className="dogear-library__tools">
        <div className="dogear-search-wrap">
          <input
            type="search"
            className="dogear-search-input"
            placeholder="Search trashed titles, authors, or filenames"
            aria-label="Search trash"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
          />
          {searchInput ? (
            <Button
              variant="secondary"
              onClick={() => {
                setSearchInput('');
                setAppliedQuery('');
              }}
            >
              Clear search
            </Button>
          ) : null}
        </div>
      </div>

      {statusMessage ? (
        <p className="dogear-inline-status" role="status">
          {statusMessage}
        </p>
      ) : null}

      {error ? (
        <div className="dogear-inline-alert" role="alert">
          <span aria-hidden="true">!</span>
          <p>{error}</p>
          <Button variant="secondary" onClick={() => void loadTrash()}>
            Retry
          </Button>
        </div>
      ) : null}

      {isLoading ? (
        <p className="dogear-library__state" role="status">
          Loading trash…
        </p>
      ) : books.length === 0 ? (
        appliedQuery ? (
          <div className="dogear-card dogear-card--neutral dogear-empty-section">
            <p className="dogear-empty-section__copy">
              No trashed matches for “{appliedQuery}”.
            </p>
            <Button
              variant="secondary"
              onClick={() => {
                setSearchInput('');
                setAppliedQuery('');
              }}
            >
              Clear search
            </Button>
          </div>
        ) : (
          <div className="dogear-card dogear-card--neutral dogear-empty-section">
            <p className="dogear-empty-section__copy">
              Trash is empty. Books moved to trash are retained for 30 days
              before permanent removal.
            </p>
          </div>
        )
      ) : (
        <>
          <div className="dogear-shelf-grid">
            {books.map((book) => {
              const daysRemaining = getTrashDaysRemaining(book.deleted_at);
              const retentionLabel =
                daysRemaining === null
                  ? 'In trash'
                  : daysRemaining === 0
                    ? 'Expires today'
                    : daysRemaining === 1
                      ? '1 day left'
                      : `${daysRemaining} days left`;

              return (
                <div key={book.id} className="dogear-book-tile">
                  <BookCover book={book} disabled />
                  <div className="dogear-book-caption dogear-book-caption--trash">
                    <span className="dogear-book-caption__status">
                      {retentionLabel}
                    </span>
                    <Button
                      variant="secondary"
                      disabled={restoringId !== null}
                      aria-busy={restoringId === book.id || undefined}
                      onClick={() => void handleRestore(book)}
                    >
                      {restoringId === book.id ? 'Restoring…' : 'Restore'}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>

          {nextCursor ? (
            <div className="dogear-library__pagination">
              <Button
                variant="secondary"
                disabled={isLoadingMore}
                aria-busy={isLoadingMore || undefined}
                onClick={() => void handleLoadMore()}
              >
                {isLoadingMore ? 'Loading…' : 'Load more'}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
