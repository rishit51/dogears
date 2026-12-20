import { apiRequest } from '../../lib/http';

export type BookFormat = 'PDF' | 'EPUB' | string;

export type ProcessingStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'READY'
  | 'READY_WITH_WARNINGS'
  | 'FAILED'
  | string;

export interface BookSummary {
  id: string;
  folder_id: string | null;
  title: string;
  original_filename: string;
  author: string | null;
  format: BookFormat;
  page_count?: number | null;
  file_size_bytes?: number;
  has_cover: boolean;
  search_available?: boolean;
  processing_status: ProcessingStatus;
  processing_error?: string | null;
  current_progress?: number | null;
  furthest_progress?: number | null;
  is_completed?: boolean;
  last_read_at?: string | null;
  created_at: string;
  updated_at: string;
  deleted_at?: string | null;
}

export interface BookDetail extends BookSummary {
  description?: string | null;
  available_tools?: string[] | Record<string, boolean>;
}

export interface PaginatedBooks {
  items: BookSummary[];
  next_cursor: string | null;
}

export interface FolderItem {
  id: string;
  parent_id: string | null;
  name: string;
  created_at: string;
  updated_at: string;
}

export interface PaginatedFolders {
  items: FolderItem[];
  next_cursor: string | null;
}

export interface ListBooksParams {
  folderId?: string | null;
  q?: string;
  trashed?: boolean;
  sort?: string;
  cursor?: string | null;
  limit?: number;
  signal?: AbortSignal;
}

export interface UpdateBookMetadataInput {
  title?: string;
  author?: string | null;
  description?: string | null;
}

export interface MoveItemsInput {
  bookIds: string[];
  folderIds: string[];
  destinationId: string | null;
}

export function getBookCoverUrl(bookId: string): string {
  return `/api/v1/books/${encodeURIComponent(bookId)}/cover`;
}

export function isBookReadable(status: ProcessingStatus): boolean {
  const normalized = status.toUpperCase();
  return normalized === 'READY' || normalized === 'READY_WITH_WARNINGS';
}

export function getTrashDaysRemaining(
  deletedAt: string | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (!deletedAt) {
    return null;
  }
  const deletedTime = new Date(deletedAt).getTime();
  if (Number.isNaN(deletedTime)) {
    return null;
  }
  const retentionMs = 30 * 24 * 60 * 60 * 1000;
  const remainingMs = deletedTime + retentionMs - nowMs;
  return Math.max(0, Math.ceil(remainingMs / (24 * 60 * 60 * 1000)));
}

/** List books via GET /api/v1/books. Omit folderId for all folders, or pass 'root' for top-level only. */
export async function listBooks({
  folderId,
  q,
  trashed,
  sort,
  cursor,
  limit,
  signal,
}: ListBooksParams = {}): Promise<PaginatedBooks> {
  const params = new URLSearchParams();
  if (folderId) {
    params.set('folder_id', folderId);
  }
  if (q && q.trim()) {
    params.set('q', q.trim());
  }
  if (trashed) {
    params.set('trashed', 'true');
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
    `/api/v1/books${query ? `?${query}` : ''}`,
    {
      method: 'GET',
      signal,
    },
  );
  return (await response.json()) as PaginatedBooks;
}

/** Fetch detailed book metadata and progress via GET /api/v1/books/{id}. */
export async function getBookDetail(
  bookId: string,
  signal?: AbortSignal,
): Promise<BookDetail> {
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}`,
    {
      method: 'GET',
      signal,
    },
  );
  return (await response.json()) as BookDetail;
}

/** Update editable book metadata via PATCH /api/v1/books/{id}. */
export async function updateBookMetadata(
  bookId: string,
  input: UpdateBookMetadataInput,
): Promise<BookDetail> {
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(input),
    },
  );
  return (await response.json()) as BookDetail;
}

/** Move a book to trash (30-day retention) via DELETE /api/v1/books/{id}. */
export async function trashBook(bookId: string): Promise<void> {
  await apiRequest(`/api/v1/books/${encodeURIComponent(bookId)}`, {
    method: 'DELETE',
  });
}

/** Restore a trashed book within 30 days via POST /api/v1/books/{id}/restore. */
export async function restoreBook(bookId: string): Promise<BookDetail | void> {
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/restore`,
    {
      method: 'POST',
    },
  );
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    return (await response.json()) as BookDetail;
  }
}

/** List child folders via GET /api/v1/folders. */
export async function listFolders({
  parentId,
  cursor,
  limit,
  signal,
}: {
  parentId?: string | null;
  cursor?: string | null;
  limit?: number;
  signal?: AbortSignal;
} = {}): Promise<PaginatedFolders> {
  const params = new URLSearchParams();
  if (parentId) {
    params.set('parent_id', parentId);
  }
  if (cursor) {
    params.set('cursor', cursor);
  }
  if (typeof limit === 'number') {
    params.set('limit', String(limit));
  }
  const query = params.toString();
  const response = await apiRequest(
    `/api/v1/folders${query ? `?${query}` : ''}`,
    {
      method: 'GET',
      signal,
    },
  );
  return (await response.json()) as PaginatedFolders;
}

/** Fetch every page of folders for a given parent using next_cursor pagination. */
export async function listAllFolders({
  parentId,
  limit = 100,
  signal,
}: {
  parentId?: string | null;
  limit?: number;
  signal?: AbortSignal;
} = {}): Promise<FolderItem[]> {
  const all: FolderItem[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;

  while (true) {
    const page = await listFolders({ parentId, cursor, limit, signal });
    for (const item of page.items) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        all.push(item);
      }
    }
    if (!page.next_cursor || seenCursors.has(page.next_cursor)) {
      break;
    }
    seenCursors.add(page.next_cursor);
    cursor = page.next_cursor;
  }

  return all;
}

/** Create a folder via POST /api/v1/folders. */
export async function createFolder({
  name,
  parentId,
}: {
  name: string;
  parentId: string | null;
}): Promise<FolderItem> {
  const response = await apiRequest('/api/v1/folders', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name,
      parent_id: parentId,
    }),
  });
  return (await response.json()) as FolderItem;
}

/** Rename a folder via PATCH /api/v1/folders/{id}. */
export async function renameFolder(
  folderId: string,
  name: string,
): Promise<FolderItem> {
  const response = await apiRequest(
    `/api/v1/folders/${encodeURIComponent(folderId)}`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name }),
    },
  );
  return (await response.json()) as FolderItem;
}

/** Delete a folder and promote its contents (including trashed books) via DELETE /api/v1/folders/{id}. */
export async function deleteFolder(folderId: string): Promise<void> {
  await apiRequest(`/api/v1/folders/${encodeURIComponent(folderId)}`, {
    method: 'DELETE',
  });
}

/** Atomically move books and/or folders via POST /api/v1/moves. */
export async function moveLibraryItems({
  bookIds,
  folderIds,
  destinationId,
}: MoveItemsInput): Promise<void> {
  await apiRequest('/api/v1/moves', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      book_ids: bookIds,
      folder_ids: folderIds,
      destination_id: destinationId,
    }),
  });
}

/** Retry failed book processing via POST /api/v1/books/{id}/retry (202). */
export async function retryBookProcessing(
  bookId: string,
): Promise<{ book_id?: string; processing_status?: ProcessingStatus }> {
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/retry`,
    {
      method: 'POST',
    },
  );
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    return (await response.json()) as {
      book_id?: string;
      processing_status?: ProcessingStatus;
    };
  }
  return {};
}

/** Upload replacement cover artwork via PUT /api/v1/books/{id}/cover. */
export async function uploadBookCover(
  bookId: string,
  file: File,
): Promise<BookDetail | void> {
  const formData = new FormData();
  formData.append('file', file);
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/cover`,
    {
      method: 'PUT',
      body: formData,
    },
  );
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    return (await response.json()) as BookDetail;
  }
}
