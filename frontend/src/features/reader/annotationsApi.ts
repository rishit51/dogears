import { ApiError, apiRequest } from '../../lib/http';
import type {
  AnnotationSort,
  BookmarkItem,
  BookmarkPositionInput,
  HighlightAnchor,
  HighlightColor,
  HighlightItem,
  PaginatedBookmarks,
  PaginatedHighlights,
} from './readerTypes';

export const HIGHLIGHT_COLORS: Array<{
  id: HighlightColor;
  label: string;
  swatchVar: string;
}> = [
  { id: 'yellow', label: 'Yellow', swatchVar: 'var(--color-highlight-yellow)' },
  { id: 'pink', label: 'Pink', swatchVar: 'var(--color-highlight-pink)' },
  { id: 'mint', label: 'Mint', swatchVar: 'var(--color-highlight-mint)' },
  {
    id: 'lavender',
    label: 'Lavender',
    swatchVar: 'var(--color-highlight-lavender)',
  },
  { id: 'orange', label: 'Orange', swatchVar: 'var(--color-highlight-orange)' },
];

export interface ListHighlightsParams {
  color?: HighlightColor | '';
  q?: string;
  sort?: AnnotationSort;
  cursor?: string | null;
  limit?: number;
  signal?: AbortSignal;
}

export interface ListBookmarksParams {
  q?: string;
  sort?: AnnotationSort;
  cursor?: string | null;
  limit?: number;
  signal?: AbortSignal;
}

/** Extract conflicting highlight ID on 409 highlight_overlap responses. */
export function extractOverlapHighlightId(error: unknown): string | null {
  if (
    !(error instanceof ApiError) ||
    error.status !== 409 ||
    error.code !== 'highlight_overlap'
  ) {
    return null;
  }
  const existing = error.details?.existing_highlight_id;
  return typeof existing === 'string' && existing ? existing : null;
}

/** Extract existing bookmark ID on 409 duplicate_bookmark responses. */
export function extractDuplicateBookmarkId(error: unknown): string | null {
  if (
    !(error instanceof ApiError) ||
    error.status !== 409 ||
    error.code !== 'duplicate_bookmark'
  ) {
    return null;
  }
  const existing = error.details?.existing_bookmark_id;
  return typeof existing === 'string' && existing ? existing : null;
}

/** List highlights via GET /api/v1/books/{id}/highlights. */
export async function listHighlights(
  bookId: string,
  {
    color,
    q,
    sort = 'created_desc',
    cursor,
    limit = 100,
    signal,
  }: ListHighlightsParams = {},
): Promise<PaginatedHighlights> {
  const params = new URLSearchParams();
  if (color) {
    params.set('color', color);
  }
  if (q && q.trim()) {
    params.set('q', q.trim());
  }
  if (sort) {
    params.set('sort', sort);
  }
  if (cursor) {
    params.set('cursor', cursor);
  }
  if (typeof limit === 'number') {
    params.set('limit', String(limit));
  }
  const query = params.toString();
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/highlights${query ? `?${query}` : ''}`,
    { method: 'GET', signal },
  );
  return (await response.json()) as PaginatedHighlights;
}

/** Create highlight via POST /api/v1/books/{id}/highlights. */
export async function createHighlight(
  bookId: string,
  payload: {
    selected_text: string;
    anchor: HighlightAnchor;
    color: HighlightColor;
    comment?: string | null;
  },
): Promise<HighlightItem> {
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/highlights`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  );
  return (await response.json()) as HighlightItem;
}

/** Update highlight color/comment via PATCH /api/v1/books/{id}/highlights/{highlightId}. */
export async function updateHighlight(
  bookId: string,
  highlightId: string,
  payload: {
    color?: HighlightColor;
    comment?: string | null;
    selected_text?: string;
    anchor?: HighlightAnchor;
  },
): Promise<HighlightItem> {
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/highlights/${encodeURIComponent(highlightId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  );
  return (await response.json()) as HighlightItem;
}

/** Delete highlight and its comment via DELETE /api/v1/books/{id}/highlights/{highlightId}. */
export async function deleteHighlight(
  bookId: string,
  highlightId: string,
): Promise<void> {
  await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/highlights/${encodeURIComponent(highlightId)}`,
    { method: 'DELETE' },
  );
}

/** List bookmarks via GET /api/v1/books/{id}/bookmarks. */
export async function listBookmarks(
  bookId: string,
  {
    q,
    sort = 'created_desc',
    cursor,
    limit = 100,
    signal,
  }: ListBookmarksParams = {},
): Promise<PaginatedBookmarks> {
  const params = new URLSearchParams();
  if (q && q.trim()) {
    params.set('q', q.trim());
  }
  if (sort) {
    params.set('sort', sort);
  }
  if (cursor) {
    params.set('cursor', cursor);
  }
  if (typeof limit === 'number') {
    params.set('limit', String(limit));
  }
  const query = params.toString();
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/bookmarks${query ? `?${query}` : ''}`,
    { method: 'GET', signal },
  );
  return (await response.json()) as PaginatedBookmarks;
}

/** Create bookmark via POST /api/v1/books/{id}/bookmarks. */
export async function createBookmark(
  bookId: string,
  payload: {
    position: BookmarkPositionInput;
    name?: string | null;
  },
): Promise<BookmarkItem> {
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/bookmarks`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  );
  return (await response.json()) as BookmarkItem;
}

/** Rename/clear bookmark label via PATCH /api/v1/books/{id}/bookmarks/{bookmarkId}. */
export async function updateBookmark(
  bookId: string,
  bookmarkId: string,
  payload: { name: string | null },
): Promise<BookmarkItem> {
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/bookmarks/${encodeURIComponent(bookmarkId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  );
  return (await response.json()) as BookmarkItem;
}

/** Delete bookmark via DELETE /api/v1/books/{id}/bookmarks/{bookmarkId}. */
export async function deleteBookmark(
  bookId: string,
  bookmarkId: string,
): Promise<void> {
  await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/bookmarks/${encodeURIComponent(bookmarkId)}`,
    { method: 'DELETE' },
  );
}
