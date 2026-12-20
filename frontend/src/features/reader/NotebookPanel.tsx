import { useState, type FormEvent } from 'react';
import { Button } from '../../components/ui/Button';
import { HIGHLIGHT_COLORS } from './annotationsApi';
import type {
  AnnotationSort,
  BookmarkItem,
  HighlightColor,
  HighlightItem,
  ReaderLocation,
} from './readerTypes';
import type { DuplicateBookmarkNotice } from './useAnnotations';

export interface NotebookPanelProps {
  currentLocation: ReaderLocation | null;
  highlights: HighlightItem[];
  highlightsNextCursor: string | null;
  isLoadingHighlights: boolean;
  highlightsError: string;
  bookmarks: BookmarkItem[];
  bookmarksNextCursor: string | null;
  isLoadingBookmarks: boolean;
  bookmarksError: string;
  colorFilter: HighlightColor | '';
  searchQuery: string;
  sortOrder: AnnotationSort;
  activeHighlightId: string | null;
  commentDrafts: Record<string, string>;
  commentErrors: Record<string, string>;
  duplicateBookmark: DuplicateBookmarkNotice | null;
  actionError: string;
  isMutating: boolean;
  onClose: () => void;
  onSelectHighlight: (highlightId: string | null) => void;
  onSetCommentDraft: (highlightId: string, text: string) => void;
  onSaveHighlightComment: (highlightId: string, comment: string | null) => void;
  onRecolorHighlight: (highlightId: string, color: HighlightColor) => void;
  onDeleteHighlight: (highlightId: string) => void;
  onJumpToHighlight: (highlight: HighlightItem) => void;
  onCreateBookmark: (name?: string | null) => void;
  onRenameBookmark: (bookmarkId: string, name: string | null) => void;
  onDeleteBookmark: (bookmarkId: string) => void;
  onJumpToBookmark: (bookmark: BookmarkItem) => void;
  onApplyFilterSort: (next: {
    color?: HighlightColor | '';
    q?: string;
    sort?: AnnotationSort;
  }) => void;
  onLoadMoreHighlights: () => void;
  onLoadMoreBookmarks: () => void;
}

function formatHighlightLocationLabel(item: HighlightItem): string {
  if (item.anchor.kind === 'pdf') {
    const startPage = item.anchor.start_page_index + 1;
    const endPage = item.anchor.end_page_index + 1;
    return startPage === endPage
      ? `Page ${startPage}`
      : `Pages ${startPage}–${endPage}`;
  }
  return item.anchor.start_spine_ref;
}

function formatBookmarkLocationLabel(item: BookmarkItem): string {
  if (item.position.kind === 'pdf') {
    return `Page ${item.position.page_index + 1}`;
  }
  return item.position.spine_ref;
}

/** Reader Notebook drawer for managing highlights, comments, filters, sorting, and bookmarks. */
export function NotebookPanel({
  currentLocation,
  highlights,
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
  duplicateBookmark,
  actionError,
  isMutating,
  onClose,
  onSelectHighlight,
  onSetCommentDraft,
  onSaveHighlightComment,
  onRecolorHighlight,
  onDeleteHighlight,
  onJumpToHighlight,
  onCreateBookmark,
  onRenameBookmark,
  onDeleteBookmark,
  onJumpToBookmark,
  onApplyFilterSort,
  onLoadMoreHighlights,
  onLoadMoreBookmarks,
}: NotebookPanelProps) {
  const [searchInput, setSearchInput] = useState(searchQuery);
  const [newBookmarkName, setNewBookmarkName] = useState('');
  const [renamingBookmarkId, setRenamingBookmarkId] = useState<string | null>(
    null,
  );
  const [bookmarkRenameInput, setBookmarkRenameInput] = useState('');

  const handleSearchSubmit = (event: FormEvent) => {
    event.preventDefault();
    onApplyFilterSort({ q: searchInput });
  };

  const handleAddBookmarkSubmit = (event: FormEvent) => {
    event.preventDefault();
    onCreateBookmark(newBookmarkName);
    setNewBookmarkName('');
  };

  return (
    <aside
      className="dogear-card dogear-card--neutral dogear-reader__panel dogear-notebook-panel"
      aria-label="Reader notebook"
    >
      <div className="dogear-reader__panel-header">
        <h2>Notebook</h2>
        <button
          type="button"
          className="dogear-dialog__close"
          aria-label="Close notebook"
          onClick={onClose}
        >
          ✕
        </button>
      </div>

      {actionError ? (
        <div className="dogear-inline-alert" role="alert">
          <p>{actionError}</p>
        </div>
      ) : null}

      {/* Shared filter & sort controls */}
      <div className="dogear-reader__panel-section">
        <form className="dogear-notebook__search" onSubmit={handleSearchSubmit}>
          <input
            type="search"
            aria-label="Filter highlights and bookmarks"
            placeholder="Search notes, passages, bookmarks…"
            className="dogear-field__input"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
          />
          <Button type="submit" variant="secondary">
            Filter
          </Button>
          {searchQuery || searchInput ? (
            <Button
              variant="secondary"
              onClick={() => {
                setSearchInput('');
                onApplyFilterSort({ q: '' });
              }}
            >
              Clear
            </Button>
          ) : null}
        </form>

        <div className="dogear-notebook__colors" role="group" aria-label="Filter by highlight color">
          <button
            type="button"
            className={`dogear-color-chip ${colorFilter === '' ? 'dogear-color-chip--selected' : ''}`}
            aria-pressed={colorFilter === ''}
            onClick={() => onApplyFilterSort({ color: '' })}
          >
            All colors
          </button>
          {HIGHLIGHT_COLORS.map((c) => {
            const selected = colorFilter === c.id;
            return (
              <button
                key={c.id}
                type="button"
                className={`dogear-color-chip ${selected ? 'dogear-color-chip--selected' : ''}`}
                aria-pressed={selected}
                aria-label={`Filter ${c.label}`}
                style={{ backgroundColor: c.swatchVar }}
                onClick={() => onApplyFilterSort({ color: selected ? '' : c.id })}
              >
                {c.label}
              </button>
            );
          })}
        </div>

        <div className="dogear-reader__btn-group">
          <span className="dogear-tag">Sort</span>
          <Button
            variant={sortOrder === 'created_desc' ? 'primary' : 'secondary'}
            aria-pressed={sortOrder === 'created_desc'}
            onClick={() => onApplyFilterSort({ sort: 'created_desc' })}
          >
            Newest
          </Button>
          <Button
            variant={sortOrder === 'created_asc' ? 'primary' : 'secondary'}
            aria-pressed={sortOrder === 'created_asc'}
            onClick={() => onApplyFilterSort({ sort: 'created_asc' })}
          >
            Oldest
          </Button>
        </div>
      </div>

      {/* Bookmarks section */}
      <section className="dogear-reader__panel-section" aria-label="Bookmarks">
        <div className="dogear-notebook__section-head">
          <span className="dogear-tag">Bookmarks ({bookmarks.length})</span>
        </div>

        <form className="dogear-notebook__bookmark-add" onSubmit={handleAddBookmarkSubmit}>
          <input
            type="text"
            aria-label="Bookmark label (optional)"
            placeholder="Bookmark label (optional)"
            className="dogear-field__input"
            value={newBookmarkName}
            disabled={!currentLocation || isMutating}
            onChange={(event) => setNewBookmarkName(event.target.value)}
          />
          <Button
            type="submit"
            variant="secondary"
            disabled={!currentLocation || isMutating}
          >
            Add bookmark
          </Button>
        </form>

        {bookmarksError ? (
          <p className="dogear-inline-alert" role="alert">
            {bookmarksError}
          </p>
        ) : null}

        {isLoadingBookmarks ? (
          <p className="dogear-move-status">Loading bookmarks…</p>
        ) : bookmarks.length === 0 ? (
          <p className="dogear-move-status">No bookmarks yet.</p>
        ) : (
          <ul className="dogear-notebook__list">
            {bookmarks.map((bm) => {
              const isDuplicateFocus =
                duplicateBookmark?.existingBookmarkId === bm.id;
              const isRenaming = renamingBookmarkId === bm.id;
              return (
                <li
                  key={bm.id}
                  className={`dogear-notebook__item ${
                    isDuplicateFocus ? 'dogear-notebook__item--active' : ''
                  }`}
                >
                  <div className="dogear-notebook__item-top">
                    <button
                      type="button"
                      className="dogear-notebook__jump-btn"
                      onClick={() => onJumpToBookmark(bm)}
                    >
                      <strong>{bm.name || 'Untitled bookmark'}</strong>
                      <span className="dogear-tag">
                        {formatBookmarkLocationLabel(bm)}
                      </span>
                    </button>
                  </div>

                  {isRenaming ? (
                    <form
                      className="dogear-notebook__edit-form"
                      onSubmit={(event) => {
                        event.preventDefault();
                        onRenameBookmark(
                          bm.id,
                          bookmarkRenameInput.trim() || null,
                        );
                        setRenamingBookmarkId(null);
                      }}
                    >
                      <input
                        type="text"
                        aria-label="Edit bookmark label"
                        className="dogear-field__input"
                        value={bookmarkRenameInput}
                        onChange={(event) =>
                          setBookmarkRenameInput(event.target.value)
                        }
                      />
                      <div className="dogear-reader__btn-group">
                        <Button type="submit" variant="primary" disabled={isMutating}>
                          Save label
                        </Button>
                        <Button
                          variant="secondary"
                          onClick={() => setRenamingBookmarkId(null)}
                        >
                          Cancel
                        </Button>
                      </div>
                    </form>
                  ) : (
                    <div className="dogear-reader__btn-group">
                      <Button
                        variant="secondary"
                        disabled={isMutating}
                        onClick={() => {
                          setRenamingBookmarkId(bm.id);
                          setBookmarkRenameInput(bm.name ?? '');
                        }}
                      >
                        Rename
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={isMutating}
                        onClick={() => onDeleteBookmark(bm.id)}
                      >
                        Delete
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {bookmarksNextCursor ? (
          <Button
            variant="secondary"
            disabled={isLoadingBookmarks}
            onClick={onLoadMoreBookmarks}
          >
            Load more bookmarks
          </Button>
        ) : null}
      </section>

      {/* Highlights section */}
      <section className="dogear-reader__panel-section" aria-label="Highlights">
        <div className="dogear-notebook__section-head">
          <span className="dogear-tag">Highlights ({highlights.length})</span>
        </div>

        {highlightsError ? (
          <p className="dogear-inline-alert" role="alert">
            {highlightsError}
          </p>
        ) : null}

        {isLoadingHighlights ? (
          <p className="dogear-move-status">Loading highlights…</p>
        ) : highlights.length === 0 ? (
          <p className="dogear-move-status">No matching highlights.</p>
        ) : (
          <ul className="dogear-notebook__list">
            {highlights.map((hl) => {
              const isSelected = activeHighlightId === hl.id;
              const draftText =
                hl.id in commentDrafts
                  ? commentDrafts[hl.id]
                  : (hl.comment ?? '');
              const draftErr = commentErrors[hl.id];
              const swatch = HIGHLIGHT_COLORS.find((c) => c.id === hl.color);
              return (
                <li
                  key={hl.id}
                  className={`dogear-notebook__item ${
                    isSelected ? 'dogear-notebook__item--active' : ''
                  }`}
                >
                  <div className="dogear-notebook__item-top">
                    <span
                      className="dogear-notebook__swatch-dot"
                      style={{ backgroundColor: swatch?.swatchVar }}
                      aria-hidden="true"
                    />
                    <button
                      type="button"
                      className="dogear-notebook__jump-btn"
                      onClick={() => {
                        onSelectHighlight(hl.id);
                        onJumpToHighlight(hl);
                      }}
                    >
                      <span className="dogear-notebook__quote">
                        “{hl.selected_text}”
                      </span>
                      <span className="dogear-tag">
                        {formatHighlightLocationLabel(hl)}
                      </span>
                    </button>
                  </div>

                  {hl.comment ? (
                    <p className="dogear-notebook__comment">{hl.comment}</p>
                  ) : null}

                  <div className="dogear-reader__btn-group">
                    <Button
                      variant="secondary"
                      onClick={() =>
                        onSelectHighlight(isSelected ? null : hl.id)
                      }
                    >
                      {isSelected ? 'Close editor' : 'Edit note'}
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={isMutating}
                      onClick={() => onDeleteHighlight(hl.id)}
                    >
                      Delete highlight
                    </Button>
                  </div>

                  {isSelected ? (
                    <div className="dogear-notebook__editor">
                      <div className="dogear-notebook__colors" role="group" aria-label="Change highlight color">
                        {HIGHLIGHT_COLORS.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            className={`dogear-color-chip ${
                              hl.color === c.id ? 'dogear-color-chip--selected' : ''
                            }`}
                            aria-pressed={hl.color === c.id}
                            aria-label={`Color ${c.label}`}
                            style={{ backgroundColor: c.swatchVar }}
                            disabled={isMutating}
                            onClick={() => onRecolorHighlight(hl.id, c.id)}
                          >
                            {c.label}
                          </button>
                        ))}
                      </div>

                      <label className="dogear-field">
                        <span className="dogear-tag">Comment</span>
                        <textarea
                          rows={2}
                          className="dogear-book-dialog__textarea"
                          aria-label="Highlight comment"
                          value={draftText}
                          onChange={(event) =>
                            onSetCommentDraft(hl.id, event.target.value)
                          }
                        />
                      </label>

                      {draftErr ? (
                        <p className="dogear-inline-alert" role="alert">
                          {draftErr}
                        </p>
                      ) : null}

                      <div className="dogear-reader__btn-group">
                        <Button
                          variant="primary"
                          disabled={isMutating}
                          onClick={() =>
                            onSaveHighlightComment(
                              hl.id,
                              draftText.trim() ? draftText.trim() : null,
                            )
                          }
                        >
                          Save comment
                        </Button>
                        {hl.comment ? (
                          <Button
                            variant="secondary"
                            disabled={isMutating}
                            onClick={() => onSaveHighlightComment(hl.id, null)}
                          >
                            Delete comment
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}

        {highlightsNextCursor ? (
          <Button
            variant="secondary"
            disabled={isLoadingHighlights}
            onClick={onLoadMoreHighlights}
          >
            Load more highlights
          </Button>
        ) : null}
      </section>
    </aside>
  );
}
