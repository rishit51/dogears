import { ApiError, apiRequest } from '../../lib/http';
import type {
  ActivitySessionItem,
  EpubManifestResponse,
  OutlineNode,
  ProgressState,
  ReadingPosition,
  SearchBookResponse,
} from './readerTypes';

function normalizeOutlineList(raw: unknown): OutlineNode[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const nodes: OutlineNode[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const record = item as Record<string, unknown>;
    const title =
      typeof record.title === 'string' && record.title.trim()
        ? record.title.trim()
        : '';
    if (!title) {
      continue;
    }
    const pageIndex =
      typeof record.page_index === 'number' &&
      Number.isInteger(record.page_index) &&
      record.page_index >= 0
        ? record.page_index
        : typeof record.page === 'number' &&
            Number.isInteger(record.page) &&
            record.page >= 0
          ? record.page
          : null;
    const href = typeof record.href === 'string' ? record.href : null;
    const resourceId =
      typeof record.resource_id === 'string' ? record.resource_id : null;
    const fragment =
      typeof record.fragment === 'string' ? record.fragment : null;
    const children = normalizeOutlineList(record.children);
    nodes.push({
      id: typeof record.id === 'string' ? record.id : undefined,
      title,
      page_index: pageIndex,
      href,
      resource_id: resourceId,
      fragment,
      children: children.length > 0 ? children : undefined,
    });
  }
  return nodes;
}

/**
 * Independently load nested table of contents via GET /api/v1/books/{id}/outline.
 * Secondary panels must never block initial rendering of the first visible page.
 */
export async function fetchBookOutline(
  bookId: string,
  signal?: AbortSignal,
): Promise<OutlineNode[]> {
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/outline`,
    {
      method: 'GET',
      signal,
    },
  );
  const payload: unknown = await response.json();
  if (Array.isArray(payload)) {
    return normalizeOutlineList(payload);
  }
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    return normalizeOutlineList(record.items ?? record.outline);
  }
  return [];
}

/** Fetch authorized EPUB spine and resource manifest via GET /api/v1/books/{id}/manifest. */
export async function fetchEpubManifest(
  bookId: string,
  signal?: AbortSignal,
): Promise<EpubManifestResponse> {
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/manifest`,
    {
      method: 'GET',
      signal,
    },
  );
  return (await response.json()) as EpubManifestResponse;
}

/** Fetch an authorized sanitized EPUB resource via GET /api/v1/books/{id}/resources/{resource_id}. */
export async function fetchEpubResourceText(
  bookId: string,
  resourceId: string,
  signal?: AbortSignal,
): Promise<{ html: string; byteLength: number }> {
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/resources/${encodeURIComponent(resourceId)}`,
    {
      method: 'GET',
      signal,
    },
  );
  const buffer = await response.arrayBuffer();
  const html = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  return { html, byteLength: buffer.byteLength };
}

function isValidReadingPosition(raw: unknown): raw is ReadingPosition {
  if (!raw || typeof raw !== 'object') {
    return false;
  }
  const record = raw as Record<string, unknown>;
  if (record.kind === 'pdf') {
    return (
      typeof record.page_index === 'number' &&
      Number.isInteger(record.page_index) &&
      record.page_index >= 0 &&
      typeof record.offset_ratio === 'number' &&
      Number.isFinite(record.offset_ratio) &&
      record.offset_ratio >= 0 &&
      record.offset_ratio <= 1
    );
  }
  if (record.kind === 'epub') {
    return (
      typeof record.spine_ref === 'string' &&
      record.spine_ref.trim().length > 0 &&
      typeof record.anchor === 'string' &&
      record.anchor.trim().length > 0
    );
  }
  return false;
}

export function normalizeProgressState(raw: unknown): ProgressState {
  if (!raw || typeof raw !== 'object') {
    throw new ApiError({
      status: 502,
      code: 'invalid_progress_response',
      message: 'Received an invalid reading progress response from the server.',
    });
  }
  const record = raw as Record<string, unknown>;
  if (
    typeof record.book_id !== 'string' ||
    typeof record.version !== 'number' ||
    !Number.isInteger(record.version) ||
    record.version < 0 ||
    typeof record.current_progress !== 'number' ||
    !Number.isFinite(record.current_progress) ||
    typeof record.furthest_progress !== 'number' ||
    !Number.isFinite(record.furthest_progress) ||
    typeof record.is_completed !== 'boolean'
  ) {
    throw new ApiError({
      status: 502,
      code: 'invalid_progress_response',
      message: 'Received an incomplete reading progress payload from the server.',
    });
  }

  let currentPosition: ReadingPosition | null = null;
  if (record.current_position !== null && record.current_position !== undefined) {
    if (!isValidReadingPosition(record.current_position)) {
      throw new ApiError({
        status: 502,
        code: 'invalid_progress_response',
        message: 'Received an unrecognized saved reading position.',
      });
    }
    currentPosition = record.current_position;
  }

  return {
    book_id: record.book_id,
    current_position: currentPosition,
    current_progress: record.current_progress,
    furthest_progress: record.furthest_progress,
    is_completed: record.is_completed,
    completed_at:
      typeof record.completed_at === 'string' ? record.completed_at : null,
    version: record.version,
    last_read_at:
      typeof record.last_read_at === 'string' ? record.last_read_at : null,
    updated_at:
      typeof record.updated_at === 'string' ? record.updated_at : null,
  };
}

/** Extract canonical ProgressState from a 409 stale_progress ApiError. */
export function extractStaleProgressState(error: unknown): ProgressState | null {
  if (
    !(error instanceof ApiError) ||
    error.status !== 409 ||
    error.code !== 'stale_progress'
  ) {
    return null;
  }
  const current = error.details?.current;
  if (!current) {
    return null;
  }
  try {
    return normalizeProgressState(current);
  } catch {
    return null;
  }
}

/** Fetch current reading progress and optimistic version via GET /api/v1/books/{id}/progress. */
export async function fetchBookProgress(
  bookId: string,
  signal?: AbortSignal,
): Promise<ProgressState> {
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/progress`,
    {
      method: 'GET',
      signal,
    },
  );
  return normalizeProgressState(await response.json());
}

/** Save reading position and percentage with optimistic version check via PUT /api/v1/books/{id}/progress. */
export async function saveBookProgress(
  bookId: string,
  payload: {
    expected_version: number;
    current_position: ReadingPosition;
    current_progress: number;
    furthest_progress?: number;
  },
  options: {
    keepalive?: boolean;
    skipUnauthorizedHandler?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<ProgressState> {
  const clampedProgress = Number(
    Math.max(0, Math.min(100, payload.current_progress)).toFixed(2),
  );
  const bodyPayload: Record<string, unknown> = {
    expected_version: payload.expected_version,
    current_position: payload.current_position,
    current_progress: clampedProgress,
  };
  if (
    typeof payload.furthest_progress === 'number' &&
    Number.isFinite(payload.furthest_progress)
  ) {
    bodyPayload.furthest_progress = Number(
      Math.max(0, Math.min(100, payload.furthest_progress)).toFixed(2),
    );
  }
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/progress`,
    {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(bodyPayload),
      keepalive: options.keepalive,
      skipUnauthorizedHandler: options.skipUnauthorizedHandler,
      signal: options.signal,
    },
  );
  return normalizeProgressState(await response.json());
}

/** Manually mark a book completed via POST /api/v1/books/{id}/progress/complete. */
export async function markBookCompleted(
  bookId: string,
  expectedVersion: number,
): Promise<ProgressState> {
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/progress/complete`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected_version: expectedVersion }),
    },
  );
  return normalizeProgressState(await response.json());
}

/** Clear manual completion via POST /api/v1/books/{id}/progress/unread. */
export async function markBookUnread(
  bookId: string,
  expectedVersion: number,
): Promise<ProgressState> {
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/progress/unread`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected_version: expectedVersion }),
    },
  );
  return normalizeProgressState(await response.json());
}

/** Reset reading position, progress, completion, and last_read_at via POST /api/v1/books/{id}/progress/reset. */
export async function resetBookProgress(
  bookId: string,
  expectedVersion: number,
): Promise<ProgressState> {
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/progress/reset`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected_version: expectedVersion }),
    },
  );
  return normalizeProgressState(await response.json());
}

/** Execute scoped in-book search via POST /api/v1/books/{id}/search. */
export async function searchBookContent(
  bookId: string,
  payload: {
    q: string;
    cursor?: string | null;
    limit?: number;
    signal?: AbortSignal;
  },
): Promise<SearchBookResponse> {
  const { q, cursor = null, limit = 30, signal } = payload;
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/search`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        q,
        cursor,
        limit,
      }),
      signal,
    },
  );
  return (await response.json()) as SearchBookResponse;
}

/** Start an optional reading activity session via POST /api/v1/books/{id}/activity. */
export async function startReadingActivity(
  bookId: string,
  payload: {
    start_position: ReadingPosition;
    device?: string | null;
    signal?: AbortSignal;
  },
): Promise<ActivitySessionItem> {
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/activity`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        start_position: payload.start_position,
        device: payload.device ?? null,
      }),
      signal: payload.signal,
    },
  );
  return (await response.json()) as ActivitySessionItem;
}

/** Send reading activity heartbeat or final close via PUT /api/v1/books/{id}/activity/{sessionId}. */
export async function updateReadingActivity(
  bookId: string,
  sessionId: string,
  payload: {
    active_duration_seconds: number;
    end_position?: ReadingPosition | null;
    closed?: boolean;
  },
  options: {
    keepalive?: boolean;
    skipUnauthorizedHandler?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<ActivitySessionItem> {
  const response = await apiRequest(
    `/api/v1/books/${encodeURIComponent(bookId)}/activity/${encodeURIComponent(sessionId)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        active_duration_seconds: Math.max(
          0,
          Math.floor(payload.active_duration_seconds),
        ),
        end_position: payload.end_position ?? null,
        closed: Boolean(payload.closed),
      }),
      keepalive: options.keepalive,
      skipUnauthorizedHandler: options.skipUnauthorizedHandler,
      signal: options.signal,
    },
  );
  return (await response.json()) as ActivitySessionItem;
}
