import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import {
  ApiError,
  clearCsrfToken,
  setUnauthorizedHandler,
} from '../../lib/http';
import { sanitizeExternalUrl } from './externalLinks';
import { loadAuthenticatedPdfSource } from './pdfRangeTransport';
import { PdfReaderAdapter } from './PdfReaderAdapter';

function buildMultiPageLinkedPdf(pageCount = 12): Uint8Array {
  const objs: Array<[number, string]> = [];
  const kids = Array.from({ length: pageCount }, (_, i) => `${4 + i} 0 R`).join(' ');
  const contentStartId = 4 + pageCount;
  const annotStartId = contentStartId + pageCount;
  objs.push([1, '<< /Type /Catalog /Pages 2 0 R >>']);
  objs.push([2, `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`]);
  objs.push([3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']);
  for (let i = 0; i < pageCount; i++) {
    const annots =
      i === 0
        ? ` /Annots [${annotStartId} 0 R ${annotStartId + 1} 0 R ${annotStartId + 2} 0 R]`
        : '';
    objs.push([
      4 + i,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentStartId + i} 0 R${annots} >>`,
    ]);
  }
  for (let i = 0; i < pageCount; i++) {
    const stream = `BT /F1 12 Tf 40 540 Td (Section ${i + 1} body text) Tj ET`;
    objs.push([
      contentStartId + i,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    ]);
  }
  const destPageObjId = 4 + (pageCount - 1);
  objs.push([
    annotStartId,
    `<< /Type /Annot /Subtype /Link /Rect [20 500 180 530] /Dest [${destPageObjId} 0 R /Fit] >>`,
  ]);
  objs.push([
    annotStartId + 1,
    '<< /Type /Annot /Subtype /Link /Rect [20 450 180 480] /A << /S /URI /URI (https://example.org/notes) >> >>',
  ]);
  objs.push([
    annotStartId + 2,
    '<< /Type /Annot /Subtype /Link /Rect [20 400 180 430] /A << /S /URI /URI (mailto:keeper@example.org) >> >>',
  ]);

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const [id, body] of objs) {
    offsets[id] = pdf.length;
    pdf += `${id} 0 obj\n${body}\nendobj\n`;
  }
  const xrefPos = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= objs.length; id++) {
    pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../tests/fixtures',
);
const TEXT_PDF_BYTES = new Uint8Array(
  fs.readFileSync(path.join(FIXTURES_DIR, 'text.pdf')),
);
const SCAN_PDF_BYTES = new Uint8Array(
  fs.readFileSync(path.join(FIXTURES_DIR, 'scan.pdf')),
);

const USER = {
  id: 'user-reader-1',
  email: 'reader@example.com',
  display_name: 'Rishit',
  analytics_enabled: true,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function sliceRangeResponse(
  fullBytes: Uint8Array,
  rangeHeader: string | null,
): Response {
  if (!rangeHeader) {
    return new Response(fullBytes, {
      status: 200,
      headers: { 'Content-Type': 'application/pdf' },
    });
  }
  const match = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${fullBytes.byteLength}` },
    });
  }
  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : fullBytes.byteLength - 1;
  if (start >= fullBytes.byteLength || requestedEnd < start) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${fullBytes.byteLength}` },
    });
  }
  const end = Math.min(requestedEnd, fullBytes.byteLength - 1);
  const chunk = fullBytes.slice(start, end + 1);
  return new Response(chunk, {
    status: 206,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Range': `bytes ${start}-${end}/${fullBytes.byteLength}`,
    },
  });
}

describe('M5 PDF Range Transport & ReaderView', () => {
  afterEach(() => {
    clearCsrfToken();
    setUnauthorizedHandler(null);
    vi.restoreAllMocks();
  });

  it('handles full 200, partial 206 byte ranges, 416 invalid range, and 401 unauthorized with real text.pdf fixture', async () => {
    // 1. 200 OK full payload
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(TEXT_PDF_BYTES, {
        status: 200,
        headers: { 'Content-Type': 'application/pdf' },
      }),
    );

    const fullSource = await loadAuthenticatedPdfSource({
      bookId: 'book-200',
      onBytesTransferred: () => undefined,
      onTransportError: () => undefined,
    });
    expect(fullSource.kind).toBe('buffer');
    expect(fullSource.bytesTransferred).toBe(TEXT_PDF_BYTES.byteLength);

    // 2. Multi-chunk 206 Partial Content via PDFDataRangeTransport
    const bytesHistory: number[] = [];
    const rangeHeaders: string[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (_input, init) => {
        const headers = init?.headers as Record<string, string> | undefined;
        const requested = headers?.Range ?? '';
        rangeHeaders.push(requested);

        // Force initial probe to return only first 256 bytes so PDF.js uses range requests
        if (requested === 'bytes=0-65535') {
          return sliceRangeResponse(TEXT_PDF_BYTES, 'bytes=0-255');
        }
        return sliceRangeResponse(TEXT_PDF_BYTES, requested);
      });

    const partialSource = await loadAuthenticatedPdfSource({
      bookId: 'book-206',
      onBytesTransferred: (total) => bytesHistory.push(total),
      onTransportError: (err) => {
        throw err;
      },
    });
    expect(partialSource.kind).toBe('range');
    expect(partialSource.totalLength).toBe(TEXT_PDF_BYTES.byteLength);

    if (partialSource.kind === 'range') {
      const doc = await pdfjsLib.getDocument({
        range: partialSource.transport,
        length: partialSource.totalLength,
        disableAutoFetch: true,
        disableStream: true,
      }).promise;

      expect(doc.numPages).toBe(2);
      const page1 = await doc.getPage(1);
      const text1 = await page1.getTextContent();
      const joined = text1.items
        .map((item) => ('str' in item ? item.str : ''))
        .join(' ');
      expect(joined).toContain('Chapter 1. The lighthouse keeper');
      expect(rangeHeaders.length).toBeGreaterThanOrEqual(2);
      expect(bytesHistory[bytesHistory.length - 1]).toBeGreaterThan(256);
      await doc.destroy();
    }
    fetchSpy.mockRestore();

    // 3. 416 Range Not Satisfiable
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(null, {
        status: 416,
        headers: { 'Content-Range': 'bytes */100' },
      }),
    );
    await expect(
      loadAuthenticatedPdfSource({
        bookId: 'book-416',
        onBytesTransferred: () => undefined,
        onTransportError: () => undefined,
      }),
    ).rejects.toMatchObject({ status: 416, code: 'range_not_satisfiable' });

    // 4. 401 Unauthorized triggers global unauthorized handler
    const onUnauthorized = vi.fn();
    setUnauthorizedHandler(onUnauthorized);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        { error: { code: 'unauthorized', message: 'Sign in required.' } },
        401,
      ),
    );
    await expect(
      loadAuthenticatedPdfSource({
        bookId: 'book-401',
        onBytesTransferred: () => undefined,
        onTransportError: () => undefined,
      }),
    ).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('renders text.pdf before failed outline loads, supports slider preview, history, zoom/rotation/theme persistence, and Back to prior folder/search', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/library?folder=f-1&q=lighthouse');

    const book = {
      id: 'b-text',
      folder_id: 'f-1',
      title: 'Lighthouse Manual',
      original_filename: 'text.pdf',
      author: 'Keeper',
      description: null,
      format: 'PDF',
      page_count: 2,
      has_cover: false,
      processing_status: 'READY',
      current_progress: 0,
      furthest_progress: 0,
      last_read_at: null,
      created_at: '2026-12-18T09:00:00Z',
      updated_at: '2026-12-18T09:00:00Z',
    };

    let failOutline = true;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === '/api/v1/folders') {
        return jsonResponse({
          items: [
            {
              id: 'f-1',
              parent_id: null,
              name: 'Maritime',
              created_at: '2026-12-10T10:00:00Z',
              updated_at: '2026-12-10T10:00:00Z',
            },
          ],
          next_cursor: null,
        });
      }
      if (url.pathname === '/api/v1/books') {
        return jsonResponse({ items: [book], next_cursor: null });
      }
      if (url.pathname === '/api/v1/books/b-text') {
        return jsonResponse(book);
      }
      if (url.pathname === '/api/v1/books/b-text/outline') {
        if (failOutline) {
          return jsonResponse(
            { error: { message: 'Outline temporarily unavailable.' } },
            503,
          );
        }
        return jsonResponse({
          items: [
            { title: 'Chapter 1', page_index: 0 },
            { title: 'Chapter 2', page_index: 1 },
          ],
        });
      }
      if (url.pathname === '/api/v1/books/b-text/content') {
        const headers = init?.headers as Record<string, string> | undefined;
        return sliceRangeResponse(TEXT_PDF_BYTES, headers?.Range ?? null);
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 500);
    });

    render(<App />);

    // Open Ready PDF book from filtered library
    await user.click(
      await screen.findByRole('button', { name: /lighthouse manual by keeper/i }),
    );

    // Page 1 renders cleanly even though /outline returned 503
    expect(
      await screen.findByText(/page 1 of 2 · 50%/i),
    ).toBeInTheDocument();

    // Open Contents panel -> see independent retryable error, then retry
    await user.click(screen.getByRole('button', { name: /^contents$/i }));
    const contentsPanel = screen.getByRole('complementary', {
      name: /table of contents/i,
    });
    expect(
      await within(contentsPanel).findByText(/outline temporarily unavailable\./i),
    ).toBeInTheDocument();

    failOutline = false;
    await user.click(
      within(contentsPanel).getByRole('button', { name: /^retry$/i }),
    );
    await user.click(
      await within(contentsPanel).findByRole('button', { name: /chapter 2/i }),
    );

    expect(
      await screen.findByText(/page 2 of 2 · 100%/i),
    ).toBeInTheDocument();

    // History back returns to page 1
    await user.click(screen.getByRole('button', { name: /history back/i }));
    expect(
      await screen.findByText(/page 1 of 2 · 50%/i),
    ).toBeInTheDocument();

    // Slider scrubbing previews without jumping, and Escape cancels preview
    const slider = screen.getByRole('slider', {
      name: /preview and jump reading progress/i,
    });
    fireEvent.change(slider, { target: { value: '100' } });
    expect(screen.getByRole('status')).toHaveTextContent(
      /preview: page 2 of 2 · 100%/i,
    );
    fireEvent.keyUp(slider, { key: 'Escape' });
    expect(screen.getByText(/page 1 of 2 · 50%/i)).toBeInTheDocument();

    // Scrub and release commits jump to page 2
    fireEvent.change(slider, { target: { value: '100' } });
    fireEvent.mouseUp(slider);
    expect(
      await screen.findByText(/page 2 of 2 · 100%/i),
    ).toBeInTheDocument();

    // Appearance: switch theme, layout mode, zoom, rotation, verify local persistence
    await user.click(screen.getByRole('button', { name: /^appearance$/i }));
    const appearancePanel = screen.getByRole('complementary', {
      name: /reader appearance/i,
    });
    await user.click(
      within(appearancePanel).getByRole('button', { name: /sepia/i }),
    );
    await user.click(
      within(appearancePanel).getByRole('button', { name: /paginated/i }),
    );
    await user.click(
      within(appearancePanel).getByRole('button', { name: /rotate 90°/i }),
    );
    await user.click(
      within(appearancePanel).getByRole('button', { name: /zoom in/i }),
    );
    expect(
      within(appearancePanel).getByText(/transferred:/i),
    ).toBeInTheDocument();

    const savedPrefs = JSON.parse(
      window.localStorage.getItem(`dogear.reader.prefs.${USER.id}`) ?? '{}',
    ) as Record<string, unknown>;
    expect(savedPrefs.theme).toBe('sepia');
    expect(savedPrefs.pdfMode).toBe('paginated');
    expect(savedPrefs.pdfRotation).toBe(90);

    // Back returns to prior library folder and search query
    await user.click(screen.getByRole('button', { name: /^← back$/i }));
    await waitFor(() => {
      expect(window.location.pathname).toBe('/library');
      expect(window.location.search).toBe('?folder=f-1&q=lighthouse');
    });
  });

  it('opens scanned image-only scan.pdf fixture and reports unavailable text selection/search', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/books/b-scan');

    const scanBook = {
      id: 'b-scan',
      folder_id: null,
      title: 'Scanned Chart',
      original_filename: 'scan.pdf',
      author: null,
      description: null,
      format: 'PDF',
      page_count: 1,
      has_cover: false,
      processing_status: 'READY_WITH_WARNINGS',
      processing_error: 'No searchable text extracted.',
      current_progress: 0,
      furthest_progress: 0,
      last_read_at: null,
      created_at: '2026-12-18T09:00:00Z',
      updated_at: '2026-12-18T09:00:00Z',
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === '/api/v1/books/b-scan') {
        return jsonResponse(scanBook);
      }
      if (url.pathname === '/api/v1/books/b-scan/outline') {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === '/api/v1/books/b-scan/content') {
        const headers = init?.headers as Record<string, string> | undefined;
        return sliceRangeResponse(SCAN_PDF_BYTES, headers?.Range ?? null);
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 500);
    });

    render(<App />);

    expect(
      await screen.findByText(/page 1 of 1 · 100%/i),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^appearance$/i }));
    expect(
      await screen.findByText(/image-only page detected/i),
    ).toBeInTheDocument();
  });

  it('supports internal PDF links with history, safe external links, retained slot sizes on unmount, and local scroll fallback', async () => {
    const user = userEvent.setup();
    const linkedPdfBytes = buildMultiPageLinkedPdf(12);

    // Verify unsafe schemes are rejected cleanly while safe links pass
    expect(sanitizeExternalUrl('https://example.org/notes')).toBe(
      'https://example.org/notes',
    );
    expect(sanitizeExternalUrl('mailto:keeper@example.org')).toBe(
      'mailto:keeper@example.org',
    );
    expect(sanitizeExternalUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeExternalUrl('vbscript:msgbox(1)')).toBeNull();
    expect(sanitizeExternalUrl('data:text/html,<script>1</script>')).toBeNull();

    // Ensure scroll fallback path (local window without scanning all 12 pages) can be exercised
    const origIntersectionObserver = globalThis.IntersectionObserver;
    // @ts-expect-error testing rAF local-window fallback when IntersectionObserver is absent
    delete globalThis.IntersectionObserver;

    try {
      window.history.replaceState(null, '', '/books/b-linked');
      const linkedBook = {
        id: 'b-linked',
        folder_id: null,
        title: 'Linked Charts',
        original_filename: 'linked.pdf',
        author: 'Archivist',
        description: null,
        format: 'PDF',
        page_count: 12,
        has_cover: false,
        processing_status: 'READY',
        current_progress: 0,
        furthest_progress: 0,
        last_read_at: null,
        created_at: '2026-12-18T09:00:00Z',
        updated_at: '2026-12-18T09:00:00Z',
      };

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/v1/me') {
          return jsonResponse(USER);
        }
        if (url.pathname === '/api/v1/books/b-linked') {
          return jsonResponse(linkedBook);
        }
        if (url.pathname === '/api/v1/books/b-linked/outline') {
          return jsonResponse({ items: [] });
        }
        if (url.pathname === '/api/v1/books/b-linked/content') {
          const headers = init?.headers as Record<string, string> | undefined;
          return sliceRangeResponse(linkedPdfBytes, headers?.Range ?? null);
        }
        return jsonResponse({ error: { message: 'Unexpected' } }, 500);
      });

      render(<App />);

      expect(
        await screen.findByText(/page 1 of 12 · 8%/i),
      ).toBeInTheDocument();

      // Switch to scroll mode if not already and inspect safe external links + internal link
      const extLink = await screen.findByRole('link', {
        name: /external link: https:\/\/example\.org\/notes/i,
      });
      expect(extLink).toHaveAttribute('target', '_blank');
      expect(extLink).toHaveAttribute('rel', 'noopener noreferrer');

      const mailLink = screen.getByRole('link', {
        name: /external link: mailto:keeper@example\.org/i,
      });
      expect(mailLink).toHaveAttribute('href', 'mailto:keeper@example.org');

      // Internal link jumps to page 12 and records navigation history
      const internalLinkBtn = screen.getByRole('button', {
        name: /jump to page 12/i,
      });
      await user.click(internalLinkBtn);

      expect(
        await screen.findByText(/page 12 of 12 · 100%/i),
      ).toBeInTheDocument();

      // Slot 0 unmounted canvas when far away at page 12, but retained measured slot dimensions
      const slot0 = document.querySelector('[data-slot-index="0"]');
      expect(slot0).not.toBeNull();
      const placeholder0 = slot0?.querySelector('.dogear-pdf-placeholder');
      expect(placeholder0).not.toBeNull();
      expect((placeholder0 as HTMLElement).style.width).not.toBe('');
      expect((placeholder0 as HTMLElement).style.height).not.toBe('');

      // History back returns to page 1
      await user.click(screen.getByRole('button', { name: /history back/i }));
      expect(
        await screen.findByText(/page 1 of 12 · 8%/i),
      ).toBeInTheDocument();

      // Fire scroll event in local fallback and assert no full 12-page getBoundingClientRect scan
      const viewport = screen.getByTestId('pdf-viewport');
      const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
      rectSpy.mockClear();
      fireEvent.scroll(viewport);
      await waitFor(() => {
        expect(rectSpy).toHaveBeenCalled();
      });
      // At page index 0, local window examines slots 0..4 plus viewport (<= 8 calls), not all 12+ slots
      expect(rectSpy.mock.calls.length).toBeLessThan(10);
    } finally {
      globalThis.IntersectionObserver = origIntersectionObserver;
    }
  });

  it('prevents initial IntersectionObserver layout drift from overriding restored scroll page index', async () => {
    const multiPdfBytes = buildMultiPageLinkedPdf(6);
    const origIntersectionObserver = globalThis.IntersectionObserver;
    const locations: number[] = [];

    class DriftingMockObserver {
      private cb: IntersectionObserverCallback;
      private targets: Element[] = [];
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
      }
      observe(el: Element) {
        this.targets.push(el);
        if (el.getAttribute('data-slot-index') === '0') {
          this.cb(
            [
              {
                target: el,
                isIntersecting: true,
                intersectionRatio: 1,
                boundingClientRect: el.getBoundingClientRect(),
                intersectionRect: el.getBoundingClientRect(),
                rootBounds: null,
                time: 0,
              } as IntersectionObserverEntry,
            ],
            this as unknown as IntersectionObserver,
          );
        }
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    }

    globalThis.IntersectionObserver =
      DriftingMockObserver as unknown as typeof IntersectionObserver;

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = new URL(String(input), 'http://localhost');
        if (url.pathname === '/api/v1/books/b-drift/content') {
          const headers = init?.headers as Record<string, string> | undefined;
          return sliceRangeResponse(multiPdfBytes, headers?.Range ?? null);
        }
        return jsonResponse({ error: { message: 'Unexpected' } }, 500);
      });

    try {
      render(
        <PdfReaderAdapter
          bookId="b-drift"
          initialPageIndex={2}
          readingMode="scroll"
          spreadMode="single"
          zoomMode="fit-width"
          zoomScale={1}
          rotation={0}
          outline={[]}
          onLocationChange={(loc) => {
            locations.push(loc.pageIndex);
          }}
        />,
      );

      await waitFor(() => {
        expect(locations.length).toBeGreaterThan(0);
      });
      // Page 3 (index 2) must never drift backward to Page 1 (index 0) during initial settle
      expect(locations).not.toContain(0);
      expect(locations[locations.length - 1]).toBe(2);
    } finally {
      globalThis.IntersectionObserver = origIntersectionObserver;
      fetchSpy.mockRestore();
    }
  });
});

it('rejects a partial response whose bytes do not match its Content-Range', async () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(new Uint8Array(8), {
      status: 206,
      headers: { 'Content-Range': 'bytes 0-15/100' },
    }),
  );
  try {
    await expect(loadAuthenticatedPdfSource({
      bookId: 'truncated',
      onTransportError: vi.fn(),
      onBytesTransferred: vi.fn(),
    })).rejects.toThrow(/inconsistent PDF range/);
  } finally {
    fetchSpy.mockRestore();
  }
});
