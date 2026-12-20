import {
  ApiError,
  apiRequest,
  buildApiErrorFromPayload,
  getCsrfToken,
} from '../../lib/http';
import type { ProcessingStatus } from './libraryApi';

export const MAX_UPLOAD_BYTES = 125 * 1024 * 1024;
const ALLOWED_EXTENSION_PATTERN = /\.(pdf|epub)$/i;
const VALID_PROCESSING_STATUSES = new Set([
  'PENDING',
  'PROCESSING',
  'READY',
  'READY_WITH_WARNINGS',
  'FAILED',
]);

function parseAcceptedUploadResponse(
  body: unknown,
  status: number,
): { bookId: string; processingStatus: ProcessingStatus } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError({
      status: status || 502,
      code: 'invalid_upload_response',
      message:
        'Unexpected response from upload server. Check your library and try again.',
    });
  }

  const record = body as Record<string, unknown>;
  const bookId =
    typeof record.book_id === 'string' ? record.book_id.trim() : '';
  const rawStatus =
    typeof record.processing_status === 'string'
      ? record.processing_status.trim()
      : '';
  const normalizedStatus = rawStatus.toUpperCase();

  if (!bookId || !VALID_PROCESSING_STATUSES.has(normalizedStatus)) {
    throw new ApiError({
      status: status || 502,
      code: 'invalid_upload_response',
      message:
        'Upload server returned an incomplete response. Check your library and try again.',
    });
  }

  return {
    bookId,
    processingStatus: normalizedStatus,
  };
}

export class UploadCancelledError extends Error {
  constructor() {
    super('Upload cancelled.');
    this.name = 'UploadCancelledError';
  }
}

export type UploadStartResult =
  | {
      kind: 'accepted';
      bookId: string;
      processingStatus: ProcessingStatus;
    }
  | {
      kind: 'duplicate';
      existingBookId: string;
      uploadId: string;
      expiresAt: string;
      message: string;
    };

export interface UploadTransferHandle {
  promise: Promise<UploadStartResult>;
  cancel: () => void;
}

export function validateUploadFile(file: File): string | null {
  if (!ALLOWED_EXTENSION_PATTERN.test(file.name)) {
    return 'Choose a PDF or EPUB file.';
  }
  if (file.size <= 0) {
    return 'The selected file is empty.';
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return 'File exceeds the 125 MB upload limit.';
  }
  return null;
}

function parseJsonSafe(rawText: string): unknown {
  if (!rawText) {
    return null;
  }
  try {
    return JSON.parse(rawText);
  } catch {
    return null;
  }
}

function extractDuplicateResult(
  body: unknown,
): Extract<UploadStartResult, { kind: 'duplicate' }> | null {
  if (!body || typeof body !== 'object') {
    return null;
  }
  const root = body as Record<string, unknown>;
  const errorObj =
    root.error && typeof root.error === 'object'
      ? (root.error as Record<string, unknown>)
      : null;
  const detailsObj =
    errorObj?.details && typeof errorObj.details === 'object'
      ? (errorObj.details as Record<string, unknown>)
      : null;

  const existingBookId =
    (typeof root.existing_book_id === 'string' && root.existing_book_id) ||
    (typeof errorObj?.existing_book_id === 'string' &&
      errorObj.existing_book_id) ||
    (typeof detailsObj?.existing_book_id === 'string' &&
      detailsObj.existing_book_id) ||
    '';

  const uploadId =
    (typeof root.upload_id === 'string' && root.upload_id) ||
    (typeof errorObj?.upload_id === 'string' && errorObj.upload_id) ||
    (typeof detailsObj?.upload_id === 'string' && detailsObj.upload_id) ||
    '';

  const expiresAt =
    (typeof root.expires_at === 'string' && root.expires_at) ||
    (typeof errorObj?.expires_at === 'string' && errorObj.expires_at) ||
    (typeof detailsObj?.expires_at === 'string' && detailsObj.expires_at) ||
    '';

  if (!existingBookId || !uploadId) {
    return null;
  }

  const message =
    (typeof errorObj?.message === 'string' && errorObj.message) ||
    (typeof root.message === 'string' && root.message) ||
    'This file matches an existing book in your library.';

  return {
    kind: 'duplicate',
    existingBookId,
    uploadId,
    expiresAt,
    message,
  };
}

/**
 * Start a multipart upload to POST /api/v1/uploads with real byte-level progress
 * and client-side cancellation support.
 */
export function startBookUpload({
  file,
  folderId,
  onProgress,
}: {
  file: File;
  folderId: string | null;
  onProgress: (percent: number | null) => void;
}): UploadTransferHandle {
  const xhr = new XMLHttpRequest();
  let cancelled = false;

  const promise = (async (): Promise<UploadStartResult> => {
    const csrfToken = await getCsrfToken();
    if (cancelled) {
      throw new UploadCancelledError();
    }

    const formData = new FormData();
    formData.append('file', file);
    if (folderId) {
      formData.append('folder_id', folderId);
    }

    return new Promise<UploadStartResult>((resolve, reject) => {
      xhr.open('POST', '/api/v1/uploads', true);
      xhr.withCredentials = true;
      xhr.setRequestHeader('X-CSRF-Token', csrfToken);

      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) {
          const pct = Math.min(
            100,
            Math.max(0, Math.round((event.loaded / event.total) * 100)),
          );
          onProgress(pct);
        } else {
          onProgress(null);
        }
      };

      xhr.onabort = () => {
        reject(new UploadCancelledError());
      };

      xhr.onerror = () => {
        reject(
          new ApiError({
            status: 0,
            code: 'network_error',
            message:
              'Upload interrupted by a network error. Check your connection and try again.',
          }),
        );
      };

      xhr.onload = () => {
        const body = parseJsonSafe(xhr.responseText);

        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            const accepted = parseAcceptedUploadResponse(body, xhr.status);
            resolve({
              kind: 'accepted',
              bookId: accepted.bookId,
              processingStatus: accepted.processingStatus,
            });
          } catch (err) {
            reject(err);
          }
          return;
        }

        if (xhr.status === 409) {
          const duplicate = extractDuplicateResult(body);
          if (duplicate) {
            resolve(duplicate);
            return;
          }
        }

        reject(
          buildApiErrorFromPayload({
            status: xhr.status,
            body,
            retryAfterHeader: xhr.getResponseHeader('Retry-After'),
            method: 'POST',
          }),
        );
      };

      xhr.send(formData);
    });
  })();

  return {
    promise,
    cancel: () => {
      cancelled = true;
      xhr.abort();
    },
  };
}

/** Confirm a staged duplicate upload once via POST /api/v1/uploads/{id}/confirm. */
export async function confirmDuplicateUpload(
  uploadId: string,
): Promise<{ bookId: string; processingStatus: ProcessingStatus }> {
  const response = await apiRequest(
    `/api/v1/uploads/${encodeURIComponent(uploadId)}/confirm`,
    {
      method: 'POST',
    },
  );
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return parseAcceptedUploadResponse(body, response.status);
}

/** Cancel a staged duplicate upload via DELETE /api/v1/uploads/{id}. */
export async function cancelStagedUpload(uploadId: string): Promise<void> {
  await apiRequest(`/api/v1/uploads/${encodeURIComponent(uploadId)}`, {
    method: 'DELETE',
  });
}
