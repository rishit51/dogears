import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { ConfirmDialog } from '../../components/ui/ConfirmDialog';
import { ApiError } from '../../lib/http';
import { BookCover } from './BookCover';
import { BookDetailsDialog } from './BookDetailsDialog';
import { FolderDialog, type FolderDialogMode } from './FolderDialog';
import {
  deleteFolder,
  getBookDetail,
  isBookReadable,
  listAllFolders,
  listBooks,
  moveLibraryItems,
  type BookSummary,
  type FolderItem,
} from './libraryApi';
import { MoveDialog, type MoveTargetPayload } from './MoveDialog';
import { UploadDialog } from './UploadDialog';

export interface LibraryBrowserProps {
  /** Optional heading id override for section landmark labeling. */
  headingId?: string;
  /** Initial folder filter ('root' for top-level only, folder UUID, or null for all books). */
  initialFolderId?: string | null;
  /** Initial search query string. */
  initialQuery?: string;
  /** Sync folder & search filters to window URL query params when mounted as /library. */
  syncUrlQuery?: boolean;
  /** Optional callback fired after any book/folder mutation so parent views (like Home) can refresh. */
  onLibraryChanged?: () => void;
  /** Open a readable book in the reader view. */
  onOpenBook?: (book: BookSummary) => void;
}

function getShelfStatusLabel(book: BookSummary): string {
  const status = book.processing_status.toUpperCase();
  if (status === 'PENDING' || status === 'PROCESSING') {
    return 'Processing';
  }
  if (status === 'FAILED') {
    return 'Failed';
  }
  if (book.is_completed) {
    return 'Finished';
  }
  const furthest = book.furthest_progress;
  const current = book.current_progress;
  if (typeof furthest === 'number' && furthest > 0) {
    const roundedFurthest = Math.round(furthest);
    if (
      typeof current === 'number' &&
      Math.round(current) !== roundedFurthest
    ) {
      return `Furthest ${roundedFurthest}%`;
    }
    return `${roundedFurthest}% read`;
  }
  return 'Unread';
}

function isDescendantOrSelf(
  candidateDestId: string | null,
  movingFolderIds: string[],
  folderMap: Record<string, FolderItem>,
): boolean {
  if (!candidateDestId || movingFolderIds.length === 0) {
    return false;
  }
  const movingSet = new Set(movingFolderIds);
  let cursor: string | null = candidateDestId;
  const seen = new Set<string>();
  while (cursor) {
    if (movingSet.has(cursor)) {
      return true;
    }
    if (seen.has(cursor)) {
      break;
    }
    seen.add(cursor);
    cursor = folderMap[cursor]?.parent_id ?? null;
  }
  return false;
}

/**
 * Reusable responsive library browser supporting nested folders, breadcrumbs,
 * metadata search, keyboard/touch/bulk moves, desktop drag-and-drop, and book details.
 */
export function LibraryBrowser({
  headingId: providedHeadingId,
  initialFolderId = null,
  initialQuery = '',
  syncUrlQuery = false,
  onLibraryChanged,
  onOpenBook,
}: LibraryBrowserProps) {
  const generatedHeadingId = useId();
  const headingId = providedHeadingId ?? generatedHeadingId;

  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(
    initialFolderId,
  );
  const [searchInput, setSearchInput] = useState(initialQuery);
  const [appliedQuery, setAppliedQuery] = useState(initialQuery.trim());

  const [books, setBooks] = useState<BookSummary[]>([]);
  const [nextBooksCursor, setNextBooksCursor] = useState<string | null>(null);
  const [childFolders, setChildFolders] = useState<FolderItem[]>([]);
  const [folderMap, setFolderMap] = useState<Record<string, FolderItem>>({});

  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [statusMessage, setStatusMessage] = useState('');

  // Selection mode for keyboard/touch/bulk moves
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedBookIds, setSelectedBookIds] = useState<string[]>([]);
  const [selectedFolderIds, setSelectedFolderIds] = useState<string[]>([]);

  // Dialog states
  const [uploadOpen, setUploadOpen] = useState(false);
  const [folderDialogMode, setFolderDialogMode] =
    useState<FolderDialogMode>(null);
  const [moveTarget, setMoveTarget] = useState<MoveTargetPayload | null>(null);
  const [activeBook, setActiveBook] = useState<BookSummary | null>(null);
  const [folderOptionsTarget, setFolderOptionsTarget] =
    useState<FolderItem | null>(null);
  const [deleteFolderTarget, setDeleteFolderTarget] =
    useState<FolderItem | null>(null);
  const [isDeletingFolder, setIsDeletingFolder] = useState(false);
  const [deleteFolderError, setDeleteFolderError] = useState('');

  // Drag-and-drop visual highlight
  const [dropHighlightKey, setDropHighlightKey] = useState<string | null>(null);

  const filterGenerationRef = useRef(0);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const onLibraryChangedRef = useRef(onLibraryChanged);
  onLibraryChangedRef.current = onLibraryChanged;

  // Sync URL query params when mounted on /library
  useEffect(() => {
    if (!syncUrlQuery || typeof window === 'undefined') {
      return;
    }
    const params = new URLSearchParams();
    if (selectedFolderId) {
      params.set('folder', selectedFolderId);
    }
    if (appliedQuery) {
      params.set('q', appliedQuery);
    }
    const nextUrl = `/library${params.toString() ? `?${params.toString()}` : ''}`;
    if (`${window.location.pathname}${window.location.search}` !== nextUrl) {
      window.history.replaceState(null, '', nextUrl);
    }
  }, [appliedQuery, selectedFolderId, syncUrlQuery]);

  // Debounce search input slightly while keeping immediate submit/clear responsive
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setAppliedQuery(searchInput.trim());
    }, 180);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  // Clear hidden bulk selections whenever active search or folder filter changes
  useEffect(() => {
    setSelectedBookIds([]);
    setSelectedFolderIds([]);
  }, [appliedQuery, selectedFolderId]);

  const registerFolders = useCallback((items: FolderItem[]) => {
    if (items.length === 0) {
      return;
    }
    setFolderMap((prev) => {
      const next = { ...prev };
      for (const item of items) {
        next[item.id] = item;
      }
      return next;
    });
  }, []);

  const loadLibrary = useCallback(
    async (signal?: AbortSignal, options?: { silent?: boolean }) => {
      filterGenerationRef.current += 1;
      const requestGeneration = filterGenerationRef.current;
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
      setIsLoadingMore(false);

      if (!options?.silent) {
        setIsLoading(true);
      }
      setError('');

      const folderParentQuery =
        selectedFolderId && selectedFolderId !== 'root'
          ? selectedFolderId
          : null;

      try {
        const [booksPage, allFolders] = await Promise.all([
          listBooks({
            folderId: selectedFolderId,
            q: appliedQuery,
            signal,
          }),
          listAllFolders({
            parentId: folderParentQuery,
            signal,
          }),
        ]);

        if (signal?.aborted || requestGeneration !== filterGenerationRef.current) {
          return;
        }

        setBooks(booksPage.items);
        setNextBooksCursor(booksPage.next_cursor);
        registerFolders(allFolders);
        setChildFolders(
          allFolders.filter((item) => item.parent_id === folderParentQuery),
        );
      } catch (err) {
        if (signal?.aborted || requestGeneration !== filterGenerationRef.current) {
          return;
        }
        setError(
          err instanceof ApiError
            ? err.message
            : 'Unable to load your library right now.',
        );
      } finally {
        if (
          !signal?.aborted &&
          requestGeneration === filterGenerationRef.current &&
          !options?.silent
        ) {
          setIsLoading(false);
        }
      }
    },
    [appliedQuery, registerFolders, selectedFolderId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadLibrary(controller.signal);
    return () => {
      controller.abort();
      loadMoreAbortRef.current?.abort();
    };
  }, [loadLibrary]);

  const hasProcessingBooks = useMemo(
    () =>
      books.some((book) => {
        const upper = book.processing_status.toUpperCase();
        return upper === 'PENDING' || upper === 'PROCESSING';
      }),
    [books],
  );

  useEffect(() => {
    if (!hasProcessingBooks) {
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void loadLibrary(controller.signal, { silent: true }).then(() => {
        onLibraryChangedRef.current?.();
      });
    }, 2500);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [hasProcessingBooks, loadLibrary]);

  const breadcrumbs = useMemo(() => {
    if (!selectedFolderId || selectedFolderId === 'root') {
      return [];
    }
    const trail: FolderItem[] = [];
    let cursor: string | null = selectedFolderId;
    const seen = new Set<string>();
    while (cursor && folderMap[cursor] && !seen.has(cursor)) {
      seen.add(cursor);
      const entry: FolderItem = folderMap[cursor];
      trail.unshift(entry);
      cursor = entry.parent_id;
    }
    return trail;
  }, [folderMap, selectedFolderId]);

  const activeFolder =
    selectedFolderId && selectedFolderId !== 'root'
      ? folderMap[selectedFolderId] ?? null
      : null;

  const headingTitle =
    selectedFolderId === 'root'
      ? 'LIBRARY ROOT'
      : activeFolder
        ? activeFolder.name
        : 'MY LIBRARY';

  const handleSelectFolder = (nextFolderId: string | null) => {
    setSelectedFolderId(nextFolderId);
    setSelectedBookIds([]);
    setSelectedFolderIds([]);
    setStatusMessage('');
  };

  const handleLoadMoreBooks = async () => {
    if (!nextBooksCursor || isLoadingMore) {
      return;
    }
    const requestGeneration = filterGenerationRef.current;
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;

    setIsLoadingMore(true);
    setError('');
    try {
      const page = await listBooks({
        folderId: selectedFolderId,
        q: appliedQuery,
        cursor: nextBooksCursor,
        signal: controller.signal,
      });
      if (
        controller.signal.aborted ||
        requestGeneration !== filterGenerationRef.current
      ) {
        return;
      }
      setBooks((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...page.items.filter((item) => !seen.has(item.id))];
      });
      setNextBooksCursor(page.next_cursor);
    } catch (err) {
      if (
        controller.signal.aborted ||
        requestGeneration !== filterGenerationRef.current
      ) {
        return;
      }
      setError(
        err instanceof ApiError ? err.message : 'Unable to load more books.',
      );
    } finally {
      if (
        !controller.signal.aborted &&
        requestGeneration === filterGenerationRef.current
      ) {
        setIsLoadingMore(false);
      }
    }
  };

  const toggleBookSelection = (bookId: string) => {
    setSelectedBookIds((prev) =>
      prev.includes(bookId)
        ? prev.filter((id) => id !== bookId)
        : [...prev, bookId],
    );
  };

  const toggleFolderSelection = (folderId: string) => {
    setSelectedFolderIds((prev) =>
      prev.includes(folderId)
        ? prev.filter((id) => id !== folderId)
        : [...prev, folderId],
    );
  };

  const handleDropOnDestination = async (
    event: React.DragEvent,
    destinationId: string | null,
  ) => {
    event.preventDefault();
    setDropHighlightKey(null);
    const rawPayload = event.dataTransfer.getData('application/x-dogear-move');
    if (!rawPayload) {
      return;
    }
    try {
      const parsed = JSON.parse(rawPayload) as {
        bookIds?: string[];
        folderIds?: string[];
      };
      const bookIds = Array.isArray(parsed.bookIds) ? parsed.bookIds : [];
      const folderIds = Array.isArray(parsed.folderIds) ? parsed.folderIds : [];
      if (bookIds.length === 0 && folderIds.length === 0) {
        return;
      }
      if (isDescendantOrSelf(destinationId, folderIds, folderMap)) {
        setError('Cannot move a folder into itself or one of its subfolders.');
        return;
      }
      await moveLibraryItems({ bookIds, folderIds, destinationId });
      setStatusMessage(
        destinationId
          ? `Moved items to ${folderMap[destinationId]?.name ?? 'folder'}.`
          : 'Moved items to Library root.',
      );
      await loadLibrary();
      onLibraryChanged?.();
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : 'Unable to move dragged item.',
      );
    }
  };

  const handleDeleteFolderConfirm = async () => {
    if (!deleteFolderTarget || isDeletingFolder) {
      return;
    }
    setIsDeletingFolder(true);
    setDeleteFolderError('');
    const target = deleteFolderTarget;
    try {
      await deleteFolder(target.id);
      setDeleteFolderTarget(null);
      setFolderOptionsTarget(null);
      setFolderMap((prev) => {
        const next = { ...prev };
        delete next[target.id];
        return next;
      });
      if (selectedFolderId === target.id) {
        setSelectedFolderId(target.parent_id ?? null);
      }
      setStatusMessage(`Deleted "${target.name}" and promoted its contents.`);
      await loadLibrary();
      onLibraryChanged?.();
    } catch (err) {
      setDeleteFolderError(
        err instanceof ApiError
          ? err.message
          : 'Unable to delete folder right now.',
      );
    } finally {
      setIsDeletingFolder(false);
    }
  };

  const selectedCount = selectedBookIds.length + selectedFolderIds.length;
  const currentParentId =
    selectedFolderId && selectedFolderId !== 'root' ? selectedFolderId : null;

  return (
    <section className="dogear-library" aria-labelledby={headingId}>
      <div className="dogear-library__header">
        <div className="dogear-library__title-group">
          {selectedFolderId !== null ? (
            <nav
              className="dogear-breadcrumbs"
              aria-label="Folder breadcrumbs"
            >
              <button
                type="button"
                className={`dogear-breadcrumbs__btn ${
                  dropHighlightKey === 'crumb-root' ? 'dogear-drop-active' : ''
                }`}
                onClick={() => handleSelectFolder(null)}
                onDragOver={(event) => {
                  event.preventDefault();
                  setDropHighlightKey('crumb-root');
                }}
                onDragLeave={() => setDropHighlightKey(null)}
                onDrop={(event) => void handleDropOnDestination(event, null)}
              >
                My Library
              </button>
              {selectedFolderId === 'root' ? (
                <span className="dogear-breadcrumbs__sep" aria-hidden="true">
                  / <span>Root only</span>
                </span>
              ) : (
                breadcrumbs.map((crumb, index) => {
                  const isLast = index === breadcrumbs.length - 1;
                  return (
                    <span
                      key={crumb.id}
                      className="dogear-breadcrumbs__item"
                    >
                      <span aria-hidden="true">/</span>
                      {isLast ? (
                        <span
                          className="dogear-breadcrumbs__current"
                          aria-current="location"
                        >
                          {crumb.name}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className={`dogear-breadcrumbs__btn ${
                            dropHighlightKey === `crumb-${crumb.id}`
                              ? 'dogear-drop-active'
                              : ''
                          }`}
                          onClick={() => handleSelectFolder(crumb.id)}
                          onDragOver={(event) => {
                            event.preventDefault();
                            setDropHighlightKey(`crumb-${crumb.id}`);
                          }}
                          onDragLeave={() => setDropHighlightKey(null)}
                          onDrop={(event) =>
                            void handleDropOnDestination(event, crumb.id)
                          }
                        >
                          {crumb.name}
                        </button>
                      )}
                    </span>
                  );
                })
              )}
            </nav>
          ) : null}

          <div className="dogear-library__heading-row">
            <h1 id={headingId} className="dogear-section-heading">
              {headingTitle}
            </h1>
            <Button variant="primary" onClick={() => setUploadOpen(true)}>
              ＋ Upload book
            </Button>
          </div>
        </div>

        {activeFolder ? (
          <div className="dogear-library__folder-actions">
            <Button
              variant="secondary"
              onClick={() =>
                setFolderDialogMode({ kind: 'rename', folder: activeFolder })
              }
            >
              Rename folder
            </Button>
            <Button
              variant="secondary"
              onClick={() =>
                setMoveTarget({ books: [], folders: [activeFolder] })
              }
            >
              Move folder…
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setDeleteFolderError('');
                setDeleteFolderTarget(activeFolder);
              }}
            >
              Delete folder
            </Button>
          </div>
        ) : null}
      </div>

      {/* Search & toolbar */}
      <div className="dogear-library__tools">
        <div className="dogear-search-wrap">
          <input
            type="search"
            className="dogear-search-input"
            placeholder="Search titles, authors, or filenames"
            aria-label="Search library"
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

        <Button
          variant="secondary"
          onClick={() =>
            setFolderDialogMode({
              kind: 'create',
              parentId: currentParentId,
              parentName: activeFolder?.name ?? 'Library root',
            })
          }
        >
          ＋ New folder
        </Button>

        <Button
          variant={selectionMode ? 'primary' : 'secondary'}
          aria-pressed={selectionMode}
          onClick={() => {
            setSelectionMode((prev) => !prev);
            setSelectedBookIds([]);
            setSelectedFolderIds([]);
          }}
        >
          {selectionMode ? 'Done selecting' : 'Select items'}
        </Button>
      </div>

      {/* Bulk selection bar */}
      {selectionMode ? (
        <div
          className="dogear-card dogear-card--neutral dogear-bulk-bar"
          role="region"
          aria-label="Bulk selection actions"
        >
          <span className="dogear-tag">{selectedCount} selected</span>
          <div className="dogear-bulk-bar__actions">
            <Button
              variant="primary"
              disabled={selectedCount === 0}
              onClick={() =>
                setMoveTarget({
                  books: books.filter((b) => selectedBookIds.includes(b.id)),
                  folders: childFolders.filter((f) =>
                    selectedFolderIds.includes(f.id),
                  ),
                })
              }
            >
              Move selected…
            </Button>
            <Button
              variant="secondary"
              disabled={selectedCount === 0}
              onClick={() => {
                setSelectedBookIds([]);
                setSelectedFolderIds([]);
              }}
            >
              Clear selection
            </Button>
          </div>
        </div>
      ) : null}

      {/* Folder chips */}
      <div className="dogear-folders" role="region" aria-label="Folders">
        <button
          type="button"
          className={`dogear-card dogear-folder-chip ${
            selectedFolderId === null ? 'dogear-folder-chip--active' : ''
          }`}
          aria-pressed={selectedFolderId === null}
          onClick={() => handleSelectFolder(null)}
        >
          All books
        </button>

        <button
          type="button"
          className={`dogear-card dogear-folder-chip ${
            selectedFolderId === 'root' ? 'dogear-folder-chip--active' : ''
          } ${dropHighlightKey === 'chip-root' ? 'dogear-drop-active' : ''}`}
          aria-pressed={selectedFolderId === 'root'}
          onClick={() => handleSelectFolder('root')}
          onDragOver={(event) => {
            event.preventDefault();
            setDropHighlightKey('chip-root');
          }}
          onDragLeave={() => setDropHighlightKey(null)}
          onDrop={(event) => void handleDropOnDestination(event, null)}
        >
          Library root
        </button>

        {childFolders.map((folder) => {
          const isChecked = selectedFolderIds.includes(folder.id);
          return (
            <div
              key={folder.id}
              className={`dogear-card dogear-folder-group ${
                dropHighlightKey === folder.id ? 'dogear-drop-active' : ''
              }`}
              draggable
              onDragStart={(event) => {
                event.dataTransfer.setData(
                  'application/x-dogear-move',
                  JSON.stringify({ bookIds: [], folderIds: [folder.id] }),
                );
                event.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={(event) => {
                event.preventDefault();
                setDropHighlightKey(folder.id);
              }}
              onDragLeave={() => setDropHighlightKey(null)}
              onDrop={(event) => void handleDropOnDestination(event, folder.id)}
            >
              {selectionMode ? (
                <label className="dogear-folder-group__check">
                  <input
                    type="checkbox"
                    checked={isChecked}
                    aria-label={`Select folder ${folder.name}`}
                    onChange={() => toggleFolderSelection(folder.id)}
                  />
                </label>
              ) : null}
              <button
                type="button"
                className="dogear-folder-group__open"
                onClick={() => handleSelectFolder(folder.id)}
              >
                {folder.name}
              </button>
              <button
                type="button"
                className="dogear-folder-group__more"
                aria-label={`Folder options for ${folder.name}`}
                onClick={() => setFolderOptionsTarget(folder)}
              >
                •••
              </button>
            </div>
          );
        })}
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
          <Button variant="secondary" onClick={() => void loadLibrary()}>
            Retry
          </Button>
        </div>
      ) : null}

      {/* Shelf cover grid */}
      {isLoading ? (
        <p className="dogear-library__state" role="status">
          Loading books…
        </p>
      ) : books.length === 0 ? (
        appliedQuery ? (
          <div className="dogear-card dogear-card--neutral dogear-empty-section">
            <p className="dogear-empty-section__copy">
              No matches for “{appliedQuery}”.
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
            <p className="dogear-empty-section__copy">No books here yet.</p>
          </div>
        )
      ) : (
        <>
          <div className="dogear-shelf-grid">
            {books.map((book) => {
              const isSelected = selectedBookIds.includes(book.id);
              return (
                <div key={book.id} className="dogear-book-tile">
                  <div className="dogear-book-tile__cover-wrap">
                    <BookCover
                      book={book}
                      draggable
                      onDragStart={(event) => {
                        event.dataTransfer.setData(
                          'application/x-dogear-move',
                          JSON.stringify({ bookIds: [book.id], folderIds: [] }),
                        );
                        event.dataTransfer.effectAllowed = 'move';
                      }}
                      onClick={() => {
                        const fmt = book.format.toUpperCase();
                        if (
                          onOpenBook &&
                          isBookReadable(book.processing_status) &&
                          (fmt === 'PDF' || fmt === 'EPUB')
                        ) {
                          onOpenBook(book);
                        } else {
                          setActiveBook(book);
                        }
                      }}
                    />
                    {selectionMode ? (
                      <label className="dogear-book-tile__checkbox">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          aria-label={`Select ${book.title}`}
                          onChange={() => toggleBookSelection(book.id)}
                        />
                      </label>
                    ) : null}
                  </div>
                  <div className="dogear-book-caption">
                    <span className="dogear-book-caption__status">
                      {getShelfStatusLabel(book)}
                    </span>
                    <button
                      type="button"
                      className="dogear-book-caption__options"
                      aria-label={`Book options for ${book.title}`}
                      onClick={() => setActiveBook(book)}
                    >
                      •••
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {nextBooksCursor ? (
            <div className="dogear-library__pagination">
              <Button
                variant="secondary"
                disabled={isLoadingMore}
                aria-busy={isLoadingMore || undefined}
                onClick={() => void handleLoadMoreBooks()}
              >
                {isLoadingMore ? 'Loading…' : 'Load more books'}
              </Button>
            </div>
          ) : null}
        </>
      )}

      {/* Folder create / rename dialog */}
      <FolderDialog
        mode={folderDialogMode}
        onSuccess={(saved) => {
          registerFolders([saved]);
          setStatusMessage(
            folderDialogMode?.kind === 'create'
              ? `Created folder "${saved.name}".`
              : `Renamed folder to "${saved.name}".`,
          );
          setFolderDialogMode(null);
          void loadLibrary();
          onLibraryChanged?.();
        }}
        onCancel={() => setFolderDialogMode(null)}
      />

      {/* Folder options dialog (keyboard & touch alternative to drag-and-drop) */}
      <ConfirmDialog
        open={Boolean(folderOptionsTarget)}
        title={folderOptionsTarget?.name ?? 'Folder options'}
        description={
          folderOptionsTarget ? (
            <div className="dogear-folder-options-list">
              <p>Choose an action for this folder.</p>
              <div className="dogear-folder-options-list__actions">
                <Button
                  variant="secondary"
                  onClick={() => {
                    const target = folderOptionsTarget;
                    setFolderOptionsTarget(null);
                    setFolderDialogMode({ kind: 'rename', folder: target });
                  }}
                >
                  Rename folder
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => {
                    const target = folderOptionsTarget;
                    setFolderOptionsTarget(null);
                    setMoveTarget({ books: [], folders: [target] });
                  }}
                >
                  Move folder…
                </Button>
                <Button
                  variant="primary"
                  onClick={() => {
                    const target = folderOptionsTarget;
                    setFolderOptionsTarget(null);
                    setDeleteFolderError('');
                    setDeleteFolderTarget(target);
                  }}
                >
                  Delete folder
                </Button>
              </div>
            </div>
          ) : null
        }
        confirmLabel="Open folder"
        onConfirm={() => {
          if (folderOptionsTarget) {
            handleSelectFolder(folderOptionsTarget.id);
            setFolderOptionsTarget(null);
          }
        }}
        onCancel={() => setFolderOptionsTarget(null)}
      />

      {/* Folder delete confirmation */}
      <ConfirmDialog
        open={Boolean(deleteFolderTarget)}
        title={`Delete "${deleteFolderTarget?.name ?? ''}"?`}
        description={
          <p>
            Deleting this folder promotes all child folders and books
            (including trashed books) to its parent folder, adding suffixes like
            (1) if sibling names collide.
          </p>
        }
        confirmLabel="Delete folder"
        isPending={isDeletingFolder}
        error={deleteFolderError}
        onConfirm={() => void handleDeleteFolderConfirm()}
        onCancel={() => {
          if (!isDeletingFolder) {
            setDeleteFolderError('');
            setDeleteFolderTarget(null);
          }
        }}
      />

      {/* Shared Move dialog */}
      <MoveDialog
        target={moveTarget}
        knownFolders={folderMap}
        onFoldersDiscovered={registerFolders}
        onSuccess={(destId) => {
          setMoveTarget(null);
          setActiveBook(null);
          setSelectionMode(false);
          setSelectedBookIds([]);
          setSelectedFolderIds([]);
          setStatusMessage(
            destId
              ? `Moved items to ${folderMap[destId]?.name ?? 'destination folder'}.`
              : 'Moved items to Library root.',
          );
          void loadLibrary();
          onLibraryChanged?.();
        }}
        onCancel={() => setMoveTarget(null)}
      />

      {/* Book details & actions dialog */}
      <BookDetailsDialog
        key={activeBook?.id}
        book={activeBook}
        knownFolders={folderMap}
        onOpenReader={
          onOpenBook
            ? (detail) => {
                setActiveBook(null);
                onOpenBook(detail);
              }
            : undefined
        }
        onUpdated={(updated) => {
          setBooks((prev) =>
            prev.map((item) => (item.id === updated.id ? updated : item)),
          );
          setActiveBook(updated);
          onLibraryChanged?.();
        }}
        onRequestMove={(bookToMove) => {
          setActiveBook(null);
          setMoveTarget({ books: [bookToMove], folders: [] });
        }}
        onTrashed={(bookId) => {
          setActiveBook(null);
          setBooks((prev) => prev.filter((item) => item.id !== bookId));
          setStatusMessage('Moved book to Trash.');
          onLibraryChanged?.();
        }}
        onClose={() => setActiveBook(null)}
      />

      {/* Book upload dialog */}
      <UploadDialog
        open={uploadOpen}
        folderId={currentParentId}
        folderName={activeFolder?.name ?? 'Library root'}
        onAccepted={({ filename }) => {
          setUploadOpen(false);
          setStatusMessage(
            `Uploaded "${filename}". Processing in the background.`,
          );
          void loadLibrary();
          onLibraryChanged?.();
        }}
        onOpenExisting={(existingBookId) => {
          setUploadOpen(false);
          const localMatch = books.find((item) => item.id === existingBookId);
          if (localMatch) {
            setActiveBook(localMatch);
            return;
          }
          void getBookDetail(existingBookId)
            .then((existing) => setActiveBook(existing))
            .catch((err: unknown) => {
              setError(
                err instanceof ApiError
                  ? err.message
                  : 'Unable to open existing book.',
              );
            });
        }}
        onClose={() => setUploadOpen(false)}
      />
    </section>
  );
}
