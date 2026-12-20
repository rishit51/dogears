import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { ApiError, buildApiErrorFromPayload } from '../../lib/http';

export const INITIAL_PDF_RANGE_BYTES = 65536;

export type ParsedContentRange =
  | { kind: 'range'; start: number; end: number; total: number }
  | { kind: 'unsatisfiable'; total: number | null };

/** Parse HTTP Content-Range headers such as "bytes 0-65535/1048576" or "bytes star/1024". */
export function parseContentRangeHeader(
  header: string | null,
): ParsedContentRange | null {
  if (!header) {
    return null;
  }
  const trimmed = header.trim();
  const rangeMatch = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(trimmed);
  if (rangeMatch) {
    const start = Number(rangeMatch[1]);
    const end = Number(rangeMatch[2]);
    const total = Number(rangeMatch[3]);
    if (
      Number.isSafeInteger(start) &&
      Number.isSafeInteger(end) &&
      Number.isSafeInteger(total) &&
      start >= 0 &&
      end >= start &&
      total > end
    ) {
      return { kind: 'range', start, end, total };
    }
    return null;
  }

  const unsatisfiableMatch = /^bytes\s+\*\/(\d+|\*)$/i.exec(trimmed);
  if (unsatisfiableMatch) {
    const total =
      unsatisfiableMatch[1] === '*' ? null : Number(unsatisfiableMatch[1]);
    return { kind: 'unsatisfiable', total };
  }

  return null;
}

export function getBookContentUrl(bookId: string): string {
  return `/api/v1/books/${encodeURIComponent(bookId)}/content`;
}

export class AuthenticatedPdfRangeTransport extends pdfjsLib.PDFDataRangeTransport {
  private readonly bookId: string;
  private readonly inFlightControllers = new Set<AbortController>();
  private readonly onBytesTransferred: (totalBytes: number) => void;
  private readonly onTransportError: (error: Error) => void;
  private bytesTransferred: number;
  private aborted = false;

  constructor({
    bookId,
    totalLength,
    initialData,
    initialBytesTransferred,
    onBytesTransferred,
    onTransportError,
  }: {
    bookId: string;
    totalLength: number;
    initialData: Uint8Array;
    initialBytesTransferred: number;
    onBytesTransferred: (totalBytes: number) => void;
    onTransportError: (error: Error) => void;
  }) {
    super(totalLength, initialData);
    this.bookId = bookId;
    this.bytesTransferred = initialBytesTransferred;
    this.onBytesTransferred = onBytesTransferred;
    this.onTransportError = onTransportError;
  }

  override requestDataRange(begin: number, end: number): void {
    if (this.aborted) {
      return;
    }

    const clampedEnd = Math.min(end, this.length);
    if (
      !Number.isFinite(begin) ||
      !Number.isFinite(clampedEnd) ||
      begin < 0 ||
      clampedEnd <= begin ||
      begin >= this.length
    ) {
      const rangeErr = new ApiError({
        status: 416,
        code: 'invalid_range',
        message: 'Requested document range is out of bounds.',
      });
      this.onTransportError(rangeErr);
      this.abort();
      return;
    }

    const controller = new AbortController();
    this.inFlightControllers.add(controller);

    void fetch(getBookContentUrl(this.bookId), {
      method: 'GET',
      credentials: 'include',
      headers: {
        Range: `bytes=${begin}-${clampedEnd - 1}`,
      },
      signal: controller.signal,
    })
      .then(async (response) => {
        if (this.aborted || controller.signal.aborted) {
          return;
        }

        if (!response.ok) {
          let parsedBody: unknown = null;
          try {
            const contentType = response.headers.get('content-type') ?? '';
            if (contentType.includes('application/json')) {
              parsedBody = await response.json();
            }
          } catch {
            parsedBody = null;
          }
          const err = buildApiErrorFromPayload({
            status: response.status,
            body: parsedBody,
            retryAfterHeader: response.headers.get('retry-after'),
            method: 'GET',
          });
          this.onTransportError(err);
          this.abort();
          return;
        }

        const buffer = await response.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        this.bytesTransferred += bytes.byteLength;
        this.onBytesTransferred(this.bytesTransferred);

        if (response.status === 200) {
          if (bytes.length !== this.length) throw new Error('PDF length changed.');
          const slice = bytes.slice(begin, clampedEnd);
          this.onDataRange(begin, slice);
          return;
        }

        if (response.status === 206) {
          const parsedRange = parseContentRangeHeader(
            response.headers.get('content-range'),
          );
          if (
            parsedRange?.kind !== 'range' ||
            parsedRange.start !== begin ||
            parsedRange.end !== clampedEnd - 1 ||
            parsedRange.total !== this.length ||
            bytes.length !== clampedEnd - begin
          ) {
            throw new Error('The server returned an inconsistent PDF range.');
          }
          this.onDataRange(begin, bytes);
          return;
        }

        this.onTransportError(
          new ApiError({
            status: response.status,
            code: 'unexpected_range_status',
            message: 'Unable to load requested document range.',
          }),
        );
        this.abort();
      })
      .catch((error: unknown) => {
        if (this.aborted || controller.signal.aborted) {
          return;
        }
        const err =
          error instanceof Error
            ? error
            : new Error('Unable to fetch document range.');
        this.onTransportError(err);
        this.abort();
      })
      .finally(() => {
        this.inFlightControllers.delete(controller);
      });
  }

  override abort(): void {
    this.aborted = true;
    for (const controller of this.inFlightControllers) {
      controller.abort();
    }
    this.inFlightControllers.clear();
  }
}

export type PdfDocumentSource =
  | {
      kind: 'buffer';
      data: Uint8Array;
      totalLength: number;
      bytesTransferred: number;
    }
  | {
      kind: 'range';
      transport: AuthenticatedPdfRangeTransport;
      totalLength: number;
      bytesTransferred: number;
    };

/**
 * Perform the initial authorized content request (bytes=0-65535) and return either
 * an in-memory buffer (200 or small 206) or a PDFDataRangeTransport for streaming ranges.
 */
export async function loadAuthenticatedPdfSource({
  bookId,
  signal,
  onBytesTransferred,
  onTransportError,
}: {
  bookId: string;
  signal?: AbortSignal;
  onBytesTransferred: (totalBytes: number) => void;
  onTransportError: (error: Error) => void;
}): Promise<PdfDocumentSource> {
  const response = await fetch(getBookContentUrl(bookId), {
    method: 'GET',
    credentials: 'include',
    headers: {
      Range: `bytes=0-${INITIAL_PDF_RANGE_BYTES - 1}`,
    },
    signal,
  });

  if (!response.ok) {
    let parsedBody: unknown = null;
    try {
      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('application/json')) {
        parsedBody = await response.json();
      }
    } catch {
      parsedBody = null;
    }

    if (response.status === 416) {
      throw new ApiError({
        status: 416,
        code: 'range_not_satisfiable',
        message: 'Requested document range is invalid or out of bounds.',
      });
    }

    throw buildApiErrorFromPayload({
      status: response.status,
      body: parsedBody,
      retryAfterHeader: response.headers.get('retry-after'),
      method: 'GET',
    });
  }

  const buffer = await response.arrayBuffer();
  const initialBytes = new Uint8Array(buffer);
  onBytesTransferred(initialBytes.byteLength);

  if (response.status === 200) {
    return {
      kind: 'buffer',
      data: initialBytes,
      totalLength: initialBytes.byteLength,
      bytesTransferred: initialBytes.byteLength,
    };
  }

  if (response.status === 206) {
    const parsedRange = parseContentRangeHeader(
      response.headers.get('content-range'),
    );
    if (
      parsedRange?.kind !== 'range' ||
      parsedRange.start !== 0 ||
      parsedRange.end + 1 !== initialBytes.length ||
      initialBytes.length > INITIAL_PDF_RANGE_BYTES
    ) {
      throw new Error('The server returned an inconsistent PDF range.');
    }

    if (initialBytes.byteLength >= parsedRange.total) {
      return {
        kind: 'buffer',
        data: initialBytes,
        totalLength: parsedRange.total,
        bytesTransferred: initialBytes.byteLength,
      };
    }

    const transport = new AuthenticatedPdfRangeTransport({
      bookId,
      totalLength: parsedRange.total,
      initialData: initialBytes,
      initialBytesTransferred: initialBytes.byteLength,
      onBytesTransferred,
      onTransportError,
    });

    return {
      kind: 'range',
      transport,
      totalLength: parsedRange.total,
      bytesTransferred: initialBytes.byteLength,
    };
  }

  throw new ApiError({
    status: response.status,
    code: 'unexpected_content_status',
    message: 'Unexpected response while loading PDF content.',
  });
}
