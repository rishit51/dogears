import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { ApiError } from '../../lib/http';
import {
  listAllFolders,
  moveLibraryItems,
  type BookSummary,
  type FolderItem,
} from './libraryApi';
import './MoveDialog.css';

export interface MoveTargetPayload {
  books: BookSummary[];
  folders: FolderItem[];
}

export interface MoveDialogProps {
  target: MoveTargetPayload | null;
  knownFolders: Record<string, FolderItem>;
  onFoldersDiscovered?: (folders: FolderItem[]) => void;
  onSuccess: (destinationId: string | null) => void;
  onCancel: () => void;
}

function isFolderOrDescendant(
  candidateId: string,
  movingFolderIds: Set<string>,
  folderMap: Record<string, FolderItem>,
): boolean {
  let cursor: string | null = candidateId;
  const visited = new Set<string>();
  while (cursor) {
    if (movingFolderIds.has(cursor)) {
      return true;
    }
    if (visited.has(cursor)) {
      break;
    }
    visited.add(cursor);
    cursor = folderMap[cursor]?.parent_id ?? null;
  }
  return false;
}

/** Accessible Move dialog shared across keyboard, touch, and bulk-selection flows. */
export function MoveDialog({
  target,
  knownFolders,
  onFoldersDiscovered,
  onSuccess,
  onCancel,
}: MoveDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const titleId = useId();

  const [browsedParentId, setBrowsedParentId] = useState<string | null>(null);
  const [children, setChildren] = useState<FolderItem[]>([]);
  const [localMap, setLocalMap] = useState<Record<string, FolderItem>>({});
  const [selectedDestId, setSelectedDestId] = useState<string | null | undefined>(
    undefined,
  );
  const [isLoading, setIsLoading] = useState(false);
  const [isMoving, setIsMoving] = useState(false);
  const [error, setError] = useState('');

  const browseAbortRef = useRef<AbortController | null>(null);
  const browseRequestIdRef = useRef(0);

  const mergedFolderMap = useMemo(
    () => ({ ...knownFolders, ...localMap }),
    [knownFolders, localMap],
  );

  const loadChildren = useCallback(
    async (parentId: string | null) => {
      browseRequestIdRef.current += 1;
      const requestId = browseRequestIdRef.current;
      browseAbortRef.current?.abort();
      const controller = new AbortController();
      browseAbortRef.current = controller;

      setIsLoading(true);
      setError('');
      try {
        const items = await listAllFolders({
          parentId,
          signal: controller.signal,
        });
        if (
          controller.signal.aborted ||
          requestId !== browseRequestIdRef.current
        ) {
          return;
        }
        if (items.length > 0) {
          setLocalMap((prev) => {
            const next = { ...prev };
            for (const item of items) {
              next[item.id] = item;
            }
            return next;
          });
          onFoldersDiscovered?.(items);
        }
        setChildren(items.filter((item) => item.parent_id === parentId));
      } catch (err) {
        if (
          controller.signal.aborted ||
          requestId !== browseRequestIdRef.current
        ) {
          return;
        }
        setError(
          err instanceof ApiError
            ? err.message
            : 'Unable to load destination folders.',
        );
      } finally {
        if (
          !controller.signal.aborted &&
          requestId === browseRequestIdRef.current
        ) {
          setIsLoading(false);
        }
      }
    },
    [onFoldersDiscovered],
  );

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    if (target) {
      openerRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      setBrowsedParentId(null);
      setSelectedDestId(undefined);
      setError('');
      if (!dialog.open && typeof dialog.showModal === 'function') {
        dialog.showModal();
      }
      void loadChildren(null);
    } else {
      browseRequestIdRef.current += 1;
      browseAbortRef.current?.abort();
      browseAbortRef.current = null;
      if (dialog.open && typeof dialog.close === 'function') {
        dialog.close();
      }
      if (openerRef.current && openerRef.current.isConnected) {
        openerRef.current.focus();
      }
      openerRef.current = null;
    }

    return () => {
      browseAbortRef.current?.abort();
    };
  }, [target, loadChildren]);

  const movingFolderIds = useMemo(
    () => new Set((target?.folders ?? []).map((f) => f.id)),
    [target],
  );

  const isAlreadyAtDestination = useCallback(
    (destId: string | null): boolean => {
      if (!target) {
        return false;
      }
      const booksMatch = target.books.every((b) => b.folder_id === destId);
      const foldersMatch = target.folders.every((f) => f.parent_id === destId);
      return booksMatch && foldersMatch;
    },
    [target],
  );

  const breadcrumbs = useMemo(() => {
    const trail: FolderItem[] = [];
    let cursor = browsedParentId;
    const seen = new Set<string>();
    while (cursor && mergedFolderMap[cursor] && !seen.has(cursor)) {
      seen.add(cursor);
      const folder = mergedFolderMap[cursor];
      trail.unshift(folder);
      cursor = folder.parent_id;
    }
    return trail;
  }, [browsedParentId, mergedFolderMap]);

  if (!target) {
    return null;
  }

  const totalCount = target.books.length + target.folders.length;
  const itemSummary =
    totalCount === 1
      ? target.books[0]?.title ?? target.folders[0]?.name ?? '1 item'
      : `${totalCount} selected items`;

  const currentFolderDisabledReason = browsedParentId
    ? isFolderOrDescendant(browsedParentId, movingFolderIds, mergedFolderMap)
      ? 'Cannot move a folder into itself or a subfolder.'
      : isAlreadyAtDestination(browsedParentId)
        ? 'Items are already in this folder.'
        : null
    : isAlreadyAtDestination(null)
      ? 'Items are already in Library root.'
      : null;

  const canConfirmSelection =
    selectedDestId !== undefined &&
    !isMoving &&
    !(
      selectedDestId !== null &&
      isFolderOrDescendant(selectedDestId, movingFolderIds, mergedFolderMap)
    ) &&
    !isAlreadyAtDestination(selectedDestId);

  const handleConfirm = async () => {
    if (!canConfirmSelection || selectedDestId === undefined) {
      return;
    }
    setIsMoving(true);
    setError('');
    try {
      await moveLibraryItems({
        bookIds: target.books.map((b) => b.id),
        folderIds: target.folders.map((f) => f.id),
        destinationId: selectedDestId,
      });
      onSuccess(selectedDestId);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : 'Unable to move selected items right now.',
      );
    } finally {
      setIsMoving(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="dogear-card dogear-card--neutral dogear-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (!isMoving) {
          onCancel();
        }
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current && !isMoving) {
          onCancel();
        }
      }}
    >
      <div className="dogear-dialog__header">
        <h2 id={titleId} className="dogear-dialog__title">
          Move {itemSummary}
        </h2>
        <button
          type="button"
          className="dogear-dialog__close"
          aria-label="Close dialog"
          disabled={isMoving}
          onClick={onCancel}
        >
          ✕
        </button>
      </div>

      <div className="dogear-move-dialog__body">
        <nav
          className="dogear-move-breadcrumbs"
          aria-label="Destination folder path"
        >
          <button
            type="button"
            className="dogear-move-breadcrumbs__btn"
            onClick={() => {
              setBrowsedParentId(null);
              void loadChildren(null);
            }}
          >
            Library root
          </button>
          {breadcrumbs.map((crumb) => (
            <span key={crumb.id} className="dogear-move-breadcrumbs__item">
              <span aria-hidden="true">/</span>
              <button
                type="button"
                className="dogear-move-breadcrumbs__btn"
                onClick={() => {
                  setBrowsedParentId(crumb.id);
                  void loadChildren(crumb.id);
                }}
              >
                {crumb.name}
              </button>
            </span>
          ))}
        </nav>

        <button
          type="button"
          className={`dogear-move-option ${
            selectedDestId === browsedParentId
              ? 'dogear-move-option--selected'
              : ''
          }`}
          disabled={Boolean(currentFolderDisabledReason)}
          onClick={() => setSelectedDestId(browsedParentId)}
        >
          <span>
            {browsedParentId
              ? `Here: ${mergedFolderMap[browsedParentId]?.name ?? 'Current folder'}`
              : 'Here: Library root'}
          </span>
          <span className="dogear-tag">
            {currentFolderDisabledReason
              ? 'Unavailable'
              : selectedDestId === browsedParentId
                ? 'Selected'
                : 'Choose'}
          </span>
        </button>

        {error ? (
          <div className="dogear-dialog__error" role="alert">
            <span aria-hidden="true">!</span>
            <p>{error}</p>
          </div>
        ) : null}

        {isLoading ? (
          <p className="dogear-move-status" role="status">
            Loading folders…
          </p>
        ) : children.length === 0 ? (
          <p className="dogear-move-status">No subfolders here.</p>
        ) : (
          <ul className="dogear-move-list">
            {children.map((folder) => {
              const invalid = isFolderOrDescendant(
                folder.id,
                movingFolderIds,
                mergedFolderMap,
              );
              const alreadyHere = isAlreadyAtDestination(folder.id);
              const isDisabled = invalid || alreadyHere;
              const isSelected = selectedDestId === folder.id;

              return (
                <li key={folder.id} className="dogear-move-list__row">
                  <button
                    type="button"
                    className={`dogear-move-option ${
                      isSelected ? 'dogear-move-option--selected' : ''
                    }`}
                    disabled={isDisabled}
                    onClick={() => setSelectedDestId(folder.id)}
                  >
                    <span className="dogear-move-option__name">
                      {folder.name}
                    </span>
                    <span className="dogear-tag">
                      {invalid
                        ? 'Blocked'
                        : alreadyHere
                          ? 'Current'
                          : isSelected
                            ? 'Selected'
                            : 'Select'}
                    </span>
                  </button>
                  <Button
                    variant="secondary"
                    disabled={invalid}
                    aria-label={`Open folder ${folder.name}`}
                    onClick={() => {
                      setBrowsedParentId(folder.id);
                      void loadChildren(folder.id);
                    }}
                  >
                    Open →
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="dogear-dialog__actions">
        <Button variant="secondary" disabled={isMoving} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          variant="primary"
          disabled={!canConfirmSelection}
          aria-busy={isMoving || undefined}
          onClick={() => void handleConfirm()}
        >
          {isMoving ? 'Moving…' : 'Move here'}
        </Button>
      </div>
    </dialog>
  );
}
