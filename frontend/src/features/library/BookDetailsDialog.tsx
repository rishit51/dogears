import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Button } from '../../components/ui/Button';
import { TextField } from '../../components/ui/TextField';
import { ApiError } from '../../lib/http';
import {
  extractStaleProgressState,
  fetchBookProgress,
  markBookCompleted,
  markBookUnread,
  resetBookProgress,
} from '../reader/readerApi';
import type { ProgressState } from '../reader/readerTypes';
import {
  getBookDetail,
  isBookReadable,
  retryBookProcessing,
  trashBook,
  updateBookMetadata,
  uploadBookCover,
  type BookDetail,
  type BookSummary,
  type FolderItem,
} from './libraryApi';
import './BookDetailsDialog.css';

export interface BookDetailsDialogProps {
  book: BookSummary | null;
  knownFolders: Record<string, FolderItem>;
  onOpenReader?: (book: BookDetail) => void;
  onUpdated: (book: BookDetail) => void;
  onRequestMove: (book: BookSummary) => void;
  onTrashed: (bookId: string) => void;
  onClose: () => void;
}

function formatBytes(bytes?: number): string | null {
  if (typeof bytes !== 'number' || Number.isNaN(bytes) || bytes < 0) {
    return null;
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Accessible dialog displaying book details, metadata editing, folder move, and trash actions. */
export function BookDetailsDialog({
  book,
  knownFolders,
  onOpenReader,
  onUpdated,
  onRequestMove,
  onTrashed,
  onClose,
}: BookDetailsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const previousBookIdRef = useRef<string | null>(null);
  const titleId = useId();
  const descriptionInputId = useId();
  const coverInputId = useId();

  const [detail, setDetail] = useState<BookDetail | null>(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [titleValue, setTitleValue] = useState('');
  const [authorValue, setAuthorValue] = useState('');
  const [descriptionValue, setDescriptionValue] = useState('');
  const [coverFile, setCoverFile] = useState<File | null>(null);
  const [titleError, setTitleError] = useState('');
  const [actionError, setActionError] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [isTrashing, setIsTrashing] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const [isProgressBusy, setIsProgressBusy] = useState(false);
  const [progressState, setProgressState] = useState<ProgressState | null>(
    null,
  );
  const [confirmingReset, setConfirmingReset] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    if (!book) {
      previousBookIdRef.current = null;
      if (dialog.open && typeof dialog.close === 'function') {
        dialog.close();
      }
      if (openerRef.current && openerRef.current.isConnected) {
        openerRef.current.focus();
      }
      openerRef.current = null;
      return;
    }

    const isNewBook = previousBookIdRef.current !== book.id;
    previousBookIdRef.current = book.id;

    if (isNewBook) {
      openerRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      setDetail(book);
      setTitleValue(book.title);
      setAuthorValue(book.author ?? '');
      setDescriptionValue('');
      setCoverFile(null);
      setTitleError('');
      setActionError('');
      setStatusMessage('');
      setIsEditing(false);
      setIsRetrying(false);
      setIsProgressBusy(false);
      setProgressState(null);
      setConfirmingReset(false);
    }

    if (!dialog.open && typeof dialog.showModal === 'function') {
      dialog.showModal();
    }

    if (!isNewBook) {
      return;
    }

    const controller = new AbortController();
    setIsLoadingDetail(true);
    getBookDetail(book.id, controller.signal)
      .then((fresh) => {
        setDetail(fresh);
        setTitleValue(fresh.title);
        setAuthorValue(fresh.author ?? '');
        setDescriptionValue(fresh.description ?? '');
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        setActionError(
          error instanceof ApiError
            ? error.message
            : 'Unable to load full book details.',
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoadingDetail(false);
        }
      });

    if (isBookReadable(book.processing_status)) {
      fetchBookProgress(book.id, controller.signal)
        .then((progress) => {
          if (!controller.signal.aborted) {
            setProgressState(progress);
          }
        })
        .catch(() => {
          // Optional for mocks/non-readable states; metadata dialog still functions.
        });
    }

    return () => {
      controller.abort();
    };
  }, [book]);

  const activeDetail: BookDetail | null =
    detail && book && detail.id === book.id ? detail : book;

  const processingUpper =
    activeDetail?.processing_status.toUpperCase() ?? '';
  const isProcessingActive =
    processingUpper === 'PENDING' || processingUpper === 'PROCESSING';
  const onUpdatedRef = useRef(onUpdated);
  onUpdatedRef.current = onUpdated;

  useEffect(() => {
    if (!activeDetail || !isProcessingActive) {
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      getBookDetail(activeDetail.id, controller.signal)
        .then((fresh) => {
          if (!cancelled) {
            setDetail(fresh);
            onUpdatedRef.current(fresh);
          }
        })
        .catch(() => undefined);
    }, 2500);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [activeDetail, isProcessingActive]);

  if (!book || !activeDetail) {
    return null;
  }

  const busy = isSaving || isTrashing || isRetrying || isProgressBusy;
  const readable = isBookReadable(activeDetail.processing_status);
  const isFailed = processingUpper === 'FAILED';
  const folderName = activeDetail.folder_id
    ? knownFolders[activeDetail.folder_id]?.name ?? 'Nested folder'
    : 'Library root';
  const sizeText = formatBytes(activeDetail.file_size_bytes);

  const handleSaveMetadata = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) {
      return;
    }
    const trimmedTitle = titleValue.trim();
    if (!trimmedTitle) {
      setTitleError('Title cannot be blank.');
      return;
    }
    setTitleError('');
    setActionError('');
    setStatusMessage('');
    setIsSaving(true);
    try {
      let updated = await updateBookMetadata(activeDetail.id, {
        title: trimmedTitle,
        author: authorValue.trim() || null,
        description: descriptionValue.trim() || null,
      });
      if (coverFile) {
        const coverUpdated = await uploadBookCover(activeDetail.id, coverFile);
        if (coverUpdated) {
          updated = coverUpdated;
        } else {
          updated = { ...updated, has_cover: true };
        }
      }
      setDetail(updated);
      setCoverFile(null);
      setIsEditing(false);
      setStatusMessage('Book details saved.');
      onUpdated(updated);
    } catch (error) {
      setActionError(
        error instanceof ApiError
          ? error.message
          : 'Unable to save book metadata.',
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleRetryProcessing = async () => {
    if (busy) {
      return;
    }
    setActionError('');
    setStatusMessage('');
    setIsRetrying(true);
    try {
      const result = await retryBookProcessing(activeDetail.id);
      const nextDetail: BookDetail = {
        ...activeDetail,
        processing_status: result.processing_status ?? 'PENDING',
        processing_error: null,
      };
      setDetail(nextDetail);
      setStatusMessage('Processing retry queued.');
      onUpdated(nextDetail);
    } catch (error) {
      setActionError(
        error instanceof ApiError
          ? error.message
          : 'Unable to retry book processing right now.',
      );
    } finally {
      setIsRetrying(false);
    }
  };

  const applyProgressUpdate = (updated: ProgressState, label: string) => {
    setProgressState(updated);
    const nextDetail: BookDetail = {
      ...activeDetail,
      current_progress: updated.current_progress,
      furthest_progress: updated.furthest_progress,
      is_completed: updated.is_completed,
      last_read_at: updated.last_read_at,
    };
    setDetail(nextDetail);
    setStatusMessage(label);
    onUpdated(nextDetail);
  };

  const handleProgressAction = async (
    action: (bookId: string, expectedVersion: number) => Promise<ProgressState>,
    successLabel: string,
  ) => {
    if (busy || !progressState) {
      return;
    }
    setActionError('');
    setStatusMessage('');
    setIsProgressBusy(true);
    try {
      const updated = await action(activeDetail.id, progressState.version);
      setConfirmingReset(false);
      applyProgressUpdate(updated, successLabel);
    } catch (error: unknown) {
      const stale = extractStaleProgressState(error);
      if (stale) {
        setConfirmingReset(false);
        setProgressState(stale);
        const syncedDetail: BookDetail = {
          ...activeDetail,
          current_progress: stale.current_progress,
          furthest_progress: stale.furthest_progress,
          is_completed: stale.is_completed,
          last_read_at: stale.last_read_at,
        };
        setDetail(syncedDetail);
        onUpdated(syncedDetail);
        setActionError(
          'Progress changed in another session. Refreshed latest version; repeat action if desired.',
        );
      } else {
        setActionError(
          error instanceof ApiError
            ? error.message
            : 'Unable to update reading progress.',
        );
      }
    } finally {
      setIsProgressBusy(false);
    }
  };

  const handleTrash = async () => {
    if (busy) {
      return;
    }
    setActionError('');
    setIsTrashing(true);
    try {
      await trashBook(activeDetail.id);
      onTrashed(activeDetail.id);
    } catch (error) {
      setActionError(
        error instanceof ApiError
          ? error.message
          : 'Unable to move book to trash.',
      );
    } finally {
      setIsTrashing(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="dogear-card dogear-card--neutral dogear-dialog dogear-book-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) {
          onClose();
        }
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current && !busy) {
          onClose();
        }
      }}
    >
      <div className="dogear-dialog__header">
        <h2 id={titleId} className="dogear-dialog__title dogear-book-dialog__title">
          {activeDetail.title}
        </h2>
        <button
          type="button"
          className="dogear-dialog__close"
          aria-label="Close dialog"
          disabled={busy}
          onClick={onClose}
        >
          ✕
        </button>
      </div>

      {statusMessage ? (
        <p className="dogear-inline-status" role="status">
          {statusMessage}
        </p>
      ) : null}

      {actionError ? (
        <div className="dogear-dialog__error" role="alert">
          <span aria-hidden="true">!</span>
          <p>{actionError}</p>
        </div>
      ) : null}

      {isEditing ? (
        <form
          className="dogear-dialog-form"
          onSubmit={handleSaveMetadata}
          noValidate
        >
          <TextField
            label="Title"
            name="book_title"
            value={titleValue}
            onChange={(event) => {
              setTitleValue(event.target.value);
              if (titleError) {
                setTitleError('');
              }
            }}
            error={titleError}
            disabled={busy}
            required
          />
          <TextField
            label="Author"
            name="book_author"
            value={authorValue}
            onChange={(event) => setAuthorValue(event.target.value)}
            disabled={busy}
          />
          <div className="dogear-field">
            <label className="dogear-field__label" htmlFor={descriptionInputId}>
              Description
            </label>
            <textarea
              id={descriptionInputId}
              className="dogear-book-dialog__textarea"
              rows={3}
              value={descriptionValue}
              onChange={(event) => setDescriptionValue(event.target.value)}
              disabled={busy}
            />
          </div>
          <div className="dogear-field">
            <label className="dogear-field__label" htmlFor={coverInputId}>
              Cover artwork (optional)
            </label>
            <input
              id={coverInputId}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="dogear-book-dialog__file-input"
              disabled={busy}
              onChange={(event) => setCoverFile(event.target.files?.[0] ?? null)}
            />
          </div>
          <div className="dogear-dialog__actions">
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                setIsEditing(false);
                setCoverFile(null);
                setTitleValue(activeDetail.title);
                setAuthorValue(activeDetail.author ?? '');
                setDescriptionValue(activeDetail.description ?? '');
              }}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={busy}
              aria-busy={isSaving || undefined}
            >
              {isSaving ? 'Saving…' : 'Save details'}
            </Button>
          </div>
        </form>
      ) : (
        <div className="dogear-book-dialog__body">
          <dl className="dogear-book-dialog__meta">
            <div>
              <dt className="dogear-tag">Author</dt>
              <dd>{activeDetail.author || 'Unknown author'}</dd>
            </div>
            <div>
              <dt className="dogear-tag">Folder</dt>
              <dd>{folderName}</dd>
            </div>
            <div>
              <dt className="dogear-tag">Format &amp; status</dt>
              <dd>
                {activeDetail.format.toUpperCase()}
                {activeDetail.page_count ? ` · ${activeDetail.page_count} pages` : ''}
                {sizeText ? ` · ${sizeText}` : ''} · {activeDetail.processing_status}
              </dd>
            </div>
            <div>
              <dt className="dogear-tag">Original file</dt>
              <dd>{activeDetail.original_filename}</dd>
            </div>
            {readable ? (
              <div>
                <dt className="dogear-tag">Reading progress</dt>
                <dd>
                  {(progressState?.is_completed ?? activeDetail.is_completed)
                    ? 'Finished'
                    : `Resume at ${Math.round(progressState?.current_progress ?? activeDetail.current_progress ?? 0)}%`}
                  {' · '}
                  Furthest reached:{' '}
                  {Math.round(
                    progressState?.furthest_progress ??
                      activeDetail.furthest_progress ??
                      0,
                  )}
                  %
                </dd>
              </div>
            ) : null}
            {activeDetail.description ? (
              <div>
                <dt className="dogear-tag">Description</dt>
                <dd>{activeDetail.description}</dd>
              </div>
            ) : null}
          </dl>

          {activeDetail.processing_error ? (
            <p className="dogear-book-dialog__warning" role="note">
              {activeDetail.processing_error}
            </p>
          ) : null}

          <p className="dogear-book-dialog__reader-note">
            {readable
              ? activeDetail.format.toUpperCase() === 'PDF' ||
                activeDetail.format.toUpperCase() === 'EPUB'
                ? processingUpper === 'READY_WITH_WARNINGS'
                  ? 'Readable with warnings (some optional tools may be unavailable).'
                  : `Ready to read in the ${activeDetail.format.toUpperCase()} reader.`
                : `Unsupported reader format (${activeDetail.format}).`
              : isFailed
                ? 'Processing failed. Retry processing while keeping your edits.'
                : 'Processing in progress. Reading is disabled until processing finishes.'}
          </p>

          {isLoadingDetail ? (
            <p className="dogear-move-status" role="status">
              Refreshing details…
            </p>
          ) : null}

          <div className="dogear-book-dialog__actions">
            {readable &&
            (activeDetail.format.toUpperCase() === 'PDF' ||
              activeDetail.format.toUpperCase() === 'EPUB') &&
            onOpenReader ? (
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => onOpenReader(activeDetail)}
              >
                Open reader
              </Button>
            ) : null}
            {isFailed ? (
              <Button
                variant="primary"
                disabled={busy}
                aria-busy={isRetrying || undefined}
                onClick={() => void handleRetryProcessing()}
              >
                {isRetrying ? 'Retrying…' : 'Retry processing'}
              </Button>
            ) : null}
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => setIsEditing(true)}
            >
              Edit details
            </Button>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => onRequestMove(activeDetail)}
            >
              Move to folder…
            </Button>
            {readable && progressState ? (
              <>
                {progressState.is_completed ? (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      void handleProgressAction(
                        markBookUnread,
                        'Marked as unread.',
                      )
                    }
                  >
                    Mark unread
                  </Button>
                ) : (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      void handleProgressAction(
                        markBookCompleted,
                        'Marked as completed.',
                      )
                    }
                  >
                    Mark completed
                  </Button>
                )}
                {!confirmingReset ? (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => setConfirmingReset(true)}
                  >
                    Reset progress
                  </Button>
                ) : (
                  <>
                    <Button
                      variant="primary"
                      disabled={busy}
                      onClick={() =>
                        void handleProgressAction(
                          resetBookProgress,
                          'Reading progress reset to 0%.',
                        )
                      }
                    >
                      Confirm reset
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() => setConfirmingReset(false)}
                    >
                      Cancel reset
                    </Button>
                  </>
                )}
              </>
            ) : null}
            <Button
              variant="primary"
              disabled={busy}
              aria-busy={isTrashing || undefined}
              onClick={() => void handleTrash()}
            >
              {isTrashing ? 'Moving to trash…' : 'Move to trash'}
            </Button>
          </div>
        </div>
      )}
    </dialog>
  );
}
