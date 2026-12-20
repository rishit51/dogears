import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearCsrfToken, setUnauthorizedHandler } from '../../lib/http';
import { AuthProvider } from '../auth/AuthProvider';
import type { BookmarkItem, HighlightItem } from './readerTypes';
import { ReaderView } from './ReaderView';

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../tests/fixtures',
);

function extractZipEntryText(zipBytes: Buffer, entryName: string): string {
  let pos = 0;
  while (
    pos + 30 <= zipBytes.length &&
    zipBytes.readUInt32LE(pos) === 0x04034b50
  ) {
    const method = zipBytes.readUInt16LE(pos + 8);
    const compSize = zipBytes.readUInt32LE(pos + 18);
    const nameLen = zipBytes.readUInt16LE(pos + 26);
    const extraLen = zipBytes.readUInt16LE(pos + 28);
    const name = zipBytes
      .subarray(pos + 30, pos + 30 + nameLen)
      .toString('utf8');
    const dataStart = pos + 30 + nameLen + extraLen;
    const raw = zipBytes.subarray(dataStart, dataStart + compSize);
    if (name === entryName) {
      return (method === 0 ? raw : zlib.inflateRawSync(raw)).toString('utf8');
    }
    pos = dataStart + compSize;
  }
  throw new Error(`Missing EPUB zip entry: ${entryName}`);
}

const REFLOW_CHAPTER_XHTML = extractZipEntryText(
  fs.readFileSync(path.join(FIXTURES_DIR, 'reflow.epub')),
  'chapter.xhtml',
);

function buildPdfWithText(pageCount = 4): Uint8Array {
  const objs: Array<[number, string]> = [];
  const kids = Array.from({ length: pageCount }, (_, i) => `${4 + i} 0 R`).join(
    ' ',
  );
  const contentStartId = 4 + pageCount;
  objs.push([1, '<< /Type /Catalog /Pages 2 0 R >>']);
  objs.push([2, `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`]);
  objs.push([3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']);
  for (let i = 0; i < pageCount; i += 1) {
    objs.push([
      4 + i,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentStartId + i} 0 R >>`,
    ]);
  }
  for (let i = 0; i < pageCount; i += 1) {
    const stream = `BT /F1 12 Tf 40 540 Td (Lighthouse harbor note on page ${i + 1}) Tj ET`;
    objs.push([
      contentStartId + i,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    ]);
  }
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const [id, body] of objs) {
    offsets[id] = pdf.length;
    pdf += `${id} 0 obj\n${body}\nendobj\n`;
  }
  const xrefPos = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= objs.length; id += 1) {
    pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

const PDF_BYTES = buildPdfWithText(4);

const USER = {
  id: 'user-m8-1',
  email: 'annotator@example.com',
  display_name: 'Rishit',
  analytics_enabled: true,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function pdfRangeResponse(
  bytes: Uint8Array,
  rangeHeader: string | null,
): Response {
  if (!rangeHeader) {
    return new Response(bytes, {
      status: 200,
      headers: { 'Content-Type': 'application/pdf' },
    });
  }
  const match = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${bytes.byteLength}` },
    });
  }
  const start = Number(match[1]);
  const end = Math.min(
    match[2] ? Number(match[2]) : bytes.byteLength - 1,
    bytes.byteLength - 1,
  );
  return new Response(bytes.slice(start, end + 1), {
    status: 206,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Range': `bytes ${start}-${end}/${bytes.byteLength}`,
    },
  });
}

describe('M8 Highlights, Comments, Bookmarks & Notebook', () => {
  afterEach(() => {
    window.localStorage.clear();
    clearCsrfToken();
    setUnauthorizedHandler(null);
    vi.restoreAllMocks();
  });

  it('supports cross-page PDF selection, Copy, color persistence, overlap edit prompt, failed-draft preservation, comment deletion, bookmarks, and Notebook filtering', async () => {
    const user = userEvent.setup();
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextSpy },
    });

    const book = {
      id: 'b-m8-pdf',
      folder_id: null,
      title: 'Coastal Charts',
      original_filename: 'coastal.pdf',
      author: 'Keeper',
      description: null,
      format: 'PDF',
      page_count: 4,
      has_cover: false,
      processing_status: 'READY',
      current_progress: 0,
      furthest_progress: 0,
      last_read_at: null,
      created_at: '2026-12-19T10:00:00Z',
      updated_at: '2026-12-19T10:00:00Z',
    };

    const existingPinkHighlight: HighlightItem = {
      id: 'hl-pink-existing',
      book_id: book.id,
      selected_text: 'Earlier pink passage',
      anchor: {
        kind: 'pdf',
        start_page_index: 0,
        end_page_index: 0,
        rects: [{ page_index: 0, x: 0.1, y: 0.2, width: 0.4, height: 0.03 }],
        start_offset: null,
        end_offset: null,
        prefix_context: '',
        suffix_context: '',
      },
      color: 'pink',
      comment: 'Check soundings',
      created_at: '2026-12-19T09:00:00Z',
      updated_at: '2026-12-19T09:00:00Z',
    };

    let highlightsStore: HighlightItem[] = [existingPinkHighlight];
    let bookmarksStore: BookmarkItem[] = [];
    let simulateNextPostOverlap = false;
    let simulateNextPatchFailure = false;
    const highlightRequests: Array<{ method: string; url: string; body?: unknown }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-m8-pdf' });
      }
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === `/api/v1/books/${book.id}`) {
        return jsonResponse(book);
      }
      if (url.pathname === `/api/v1/books/${book.id}/outline`) {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === `/api/v1/books/${book.id}/content`) {
        const headers = init?.headers as Record<string, string> | undefined;
        return pdfRangeResponse(PDF_BYTES, headers?.Range ?? null);
      }
      if (url.pathname === `/api/v1/books/${book.id}/progress`) {
        return jsonResponse({
          book_id: book.id,
          current_position: null,
          current_progress: 0,
          furthest_progress: 0,
          is_completed: false,
          completed_at: null,
          version: 0,
          last_read_at: null,
          updated_at: null,
        });
      }
      if (url.pathname === `/api/v1/books/${book.id}/highlights`) {
        if (method === 'GET') {
          highlightRequests.push({ method, url: url.pathname + url.search });
          const colorParam = url.searchParams.get('color');
          const qParam = (url.searchParams.get('q') ?? '').trim().toLowerCase();
          const sortParam = url.searchParams.get('sort') ?? 'created_desc';
          let filtered = [...highlightsStore];
          if (colorParam) {
            filtered = filtered.filter((h) => h.color === colorParam);
          }
          if (qParam) {
            filtered = filtered.filter(
              (h) =>
                h.selected_text.toLowerCase().includes(qParam) ||
                (h.comment ?? '').toLowerCase().includes(qParam),
            );
          }
          if (sortParam === 'created_asc') {
            filtered.reverse();
          }
          return jsonResponse({ items: filtered, next_cursor: null });
        }
        if (method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            selected_text: string;
            anchor: HighlightItem['anchor'];
            color: HighlightItem['color'];
            comment?: string | null;
          };
          highlightRequests.push({ method, url: url.pathname, body });
          if (simulateNextPostOverlap) {
            simulateNextPostOverlap = false;
            return jsonResponse(
              {
                error: {
                  code: 'highlight_overlap',
                  message: 'Highlight overlaps with an existing highlight.',
                  existing_highlight_id: existingPinkHighlight.id,
                },
              },
              409,
            );
          }
          const created: HighlightItem = {
            id: `hl-${highlightsStore.length + 1}`,
            book_id: book.id,
            selected_text: body.selected_text,
            anchor: body.anchor,
            color: body.color,
            comment: body.comment ?? null,
            created_at: '2026-12-19T12:00:00Z',
            updated_at: '2026-12-19T12:00:00Z',
          };
          highlightsStore = [created, ...highlightsStore];
          return jsonResponse(created, 201);
        }
      }
      if (url.pathname.startsWith(`/api/v1/books/${book.id}/highlights/`)) {
        const hid = url.pathname.split('/').pop()!;
        if (method === 'PATCH') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            color?: HighlightItem['color'];
            comment?: string | null;
          };
          highlightRequests.push({ method, url: url.pathname, body });
          if (simulateNextPatchFailure) {
            simulateNextPatchFailure = false;
            return jsonResponse(
              { error: { message: 'Temporary database write failure.' } },
              500,
            );
          }
          highlightsStore = highlightsStore.map((h) =>
            h.id === hid
              ? {
                  ...h,
                  color: body.color ?? h.color,
                  comment:
                    'comment' in body ? (body.comment ?? null) : h.comment,
                  updated_at: '2026-12-19T12:05:00Z',
                }
              : h,
          );
          const updated = highlightsStore.find((h) => h.id === hid);
          return jsonResponse(updated, 200);
        }
        if (method === 'DELETE') {
          highlightRequests.push({ method, url: url.pathname });
          highlightsStore = highlightsStore.filter((h) => h.id !== hid);
          return new Response(null, { status: 204 });
        }
      }
      if (url.pathname === `/api/v1/books/${book.id}/bookmarks`) {
        if (method === 'GET') {
          return jsonResponse({ items: bookmarksStore, next_cursor: null });
        }
        if (method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            position: { kind: 'pdf'; page_index: number };
            name?: string | null;
          };
          const duplicate = bookmarksStore.find(
            (b) =>
              b.position.kind === 'pdf' &&
              b.position.page_index === body.position.page_index,
          );
          if (duplicate) {
            return jsonResponse(
              {
                error: {
                  code: 'duplicate_bookmark',
                  message: 'A bookmark already exists at this location.',
                  existing_bookmark_id: duplicate.id,
                },
              },
              409,
            );
          }
          const created: BookmarkItem = {
            id: `bm-${bookmarksStore.length + 1}`,
            book_id: book.id,
            name: body.name ?? null,
            position: { kind: 'pdf', page_index: body.position.page_index },
            created_at: '2026-12-19T12:00:00Z',
            updated_at: '2026-12-19T12:00:00Z',
          };
          bookmarksStore = [created, ...bookmarksStore];
          return jsonResponse(created, 201);
        }
      }
      if (url.pathname.startsWith(`/api/v1/books/${book.id}/bookmarks/`)) {
        const bid = url.pathname.split('/').pop()!;
        if (method === 'PATCH') {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            name: string | null;
          };
          bookmarksStore = bookmarksStore.map((b) =>
            b.id === bid ? { ...b, name: body.name } : b,
          );
          return jsonResponse(
            bookmarksStore.find((b) => b.id === bid),
            200,
          );
        }
        if (method === 'DELETE') {
          bookmarksStore = bookmarksStore.filter((b) => b.id !== bid);
          return new Response(null, { status: 204 });
        }
      }

      return jsonResponse({ error: { message: 'Unexpected' } }, 500);
    });

    render(
      <AuthProvider>
        <ReaderView bookId={book.id} initialBook={book} onBack={vi.fn()} />
      </AuthProvider>,
    );

    expect(
      await screen.findByText(/page 1 of 4 · 25%/i),
    ).toBeInTheDocument();

    // Existing highlight overlay is rendered on page 1
    expect(
      await screen.findByRole('button', {
        name: /highlight \(pink\): earlier pink passage/i,
      }),
    ).toBeInTheDocument();

    // Wait for page 1 and page 2 text spans to render, then create a cross-page selection!
    const page1Layer = await waitFor(() => {
      const el = document.querySelector(
        '[data-page-index="0"] .dogear-pdf-page__text-layer',
      );
      expect(el?.textContent).toContain('Lighthouse harbor');
      return el!;
    });
    const page2Layer = await waitFor(() => {
      const el = document.querySelector(
        '[data-page-index="1"] .dogear-pdf-page__text-layer',
      );
      expect(el?.textContent).toContain('Lighthouse harbor');
      return el!;
    });

    const p1Span = page1Layer.querySelector('span')!.firstChild!;
    const p2Span = page2Layer.querySelector('span')!.firstChild!;
    const range = document.createRange();
    range.setStart(p1Span, 0);
    range.setEnd(p2Span, 17);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    fireEvent.mouseUp(screen.getByTestId('pdf-viewport'));

    const selBar = await screen.findByRole('region', {
      name: /text selection actions/i,
    });

    // Verify Copy works
    await user.click(within(selBar).getByRole('button', { name: /^copy$/i }));
    expect(writeTextSpy).toHaveBeenCalledTimes(1);

    // Add note + save highlight with Mint color
    await user.click(
      within(selBar).getByRole('button', { name: /add note/i }),
    );
    await user.type(
      within(selBar).getByRole('textbox', { name: /new highlight note/i }),
      'Cross-page note',
    );
    await user.click(
      within(selBar).getByRole('button', { name: /highlight mint/i }),
    );

    const postReq = highlightRequests.find((r) => r.method === 'POST');
    expect(postReq).toBeDefined();
    expect(postReq!.body).toMatchObject({
      color: 'mint',
      comment: 'Cross-page note',
      anchor: {
        kind: 'pdf',
        start_page_index: 0,
        end_page_index: 1,
      },
    });

    // Persisted lastHighlightColor in localStorage
    const savedPrefs = JSON.parse(
      window.localStorage.getItem(`dogear.reader.prefs.${USER.id}`) ?? '{}',
    ) as Record<string, unknown>;
    expect(savedPrefs.lastHighlightColor).toBe('mint');

    // Cross-page highlight overlays render on both Page 1 & Page 2
    await waitFor(() => {
      expect(
        document.querySelectorAll('.dogear-pdf-highlight--mint').length,
      ).toBe(2);
    });

    // Trigger 409 highlight_overlap & test Edit existing highlight flow
    simulateNextPostOverlap = true;
    sel.removeAllRanges();
    sel.addRange(range);
    fireEvent.mouseUp(screen.getByTestId('pdf-viewport'));
    const selBar2 = await screen.findByRole('region', {
      name: /text selection actions/i,
    });
    await user.click(
      within(selBar2).getByRole('button', { name: /highlight yellow/i }),
    );

    const overlapNotice = await screen.findByRole('alert', {
      name: /highlight overlap notice/i,
    });
    await user.click(
      within(overlapNotice).getByRole('button', {
        name: /edit existing highlight/i,
      }),
    );

    // Notebook opens with existing pink highlight active; edit comment & simulate failure preserving draft!
    const notebook = await screen.findByRole('complementary', {
      name: /reader notebook/i,
    });
    const commentBox = within(notebook).getByRole('textbox', {
      name: /highlight comment/i,
    });
    await user.clear(commentBox);
    await user.type(commentBox, 'Draft preserved across failure');

    simulateNextPatchFailure = true;
    await user.click(
      within(notebook).getByRole('button', { name: /save comment/i }),
    );
    expect(
      await within(notebook).findByText(/temporary database write failure\./i),
    ).toBeInTheDocument();
    expect(
      (
        within(notebook).getByRole('textbox', {
          name: /highlight comment/i,
        }) as HTMLTextAreaElement
      ).value,
    ).toBe('Draft preserved across failure');

    // Retry succeeds, then Delete comment sends { comment: null } while keeping highlight
    await user.click(
      within(notebook).getByRole('button', { name: /save comment/i }),
    );
    await waitFor(() => {
      expect(
        within(notebook).queryByText(/temporary database write failure\./i),
      ).toBeNull();
    });
    await user.click(
      within(notebook).getByRole('button', { name: /delete comment/i }),
    );
    expect(
      highlightRequests.some(
        (r) =>
          r.method === 'PATCH' &&
          JSON.stringify(r.body) === JSON.stringify({ comment: null }),
      ),
    ).toBe(true);

    // Filter Notebook by Mint color + Search query + Sort Oldest
    await user.click(
      within(notebook).getByRole('button', { name: /filter mint/i }),
    );
    await waitFor(() => {
      expect(
        highlightRequests.some(
          (r) => r.method === 'GET' && r.url.includes('color=mint'),
        ),
      ).toBe(true);
    });
    await user.click(
      within(notebook).getByRole('button', { name: /^oldest$/i }),
    );
    await waitFor(() => {
      expect(
        highlightRequests.some(
          (r) => r.method === 'GET' && r.url.includes('sort=created_asc'),
        ),
      ).toBe(true);
    });

    // Bookmarks: Create -> Duplicate 409 check -> Rename -> Jump -> Delete
    await user.click(
      within(notebook).getByRole('button', { name: /add bookmark/i }),
    );
    expect(
      await within(notebook).findByText(/untitled bookmark/i),
    ).toBeInTheDocument();

    // Attempt duplicate bookmark at same PDF page
    await user.click(
      within(notebook).getByRole('button', { name: /add bookmark/i }),
    );
    expect(
      await screen.findByRole('alert', { name: /duplicate bookmark notice/i }),
    ).toBeInTheDocument();

    // Rename bookmark
    await user.click(
      within(notebook).getByRole('button', { name: /^rename$/i }),
    );
    await user.type(
      within(notebook).getByRole('textbox', { name: /edit bookmark label/i }),
      'Harbor Entrance',
    );
    await user.click(
      within(notebook).getByRole('button', { name: /save label/i }),
    );
    expect(
      await within(notebook).findByText(/harbor entrance/i),
    ).toBeInTheDocument();

    // Jump to page 3, then click Harbor Entrance bookmark to return to page 1
    await user.click(screen.getByRole('button', { name: /next →/i }));
    await user.click(screen.getByRole('button', { name: /next →/i }));
    expect(
      await screen.findByText(/page 3 of 4 · 75%/i),
    ).toBeInTheDocument();
    await user.click(
      within(notebook).getByRole('button', { name: /harbor entrance/i }),
    );
    expect(
      await screen.findByText(/page 1 of 4 · 25%/i),
    ).toBeInTheDocument();

    // Delete bookmark
    await user.click(
      within(notebook).getByRole('button', { name: /^delete$/i }),
    );
    await waitFor(() => {
      expect(within(notebook).queryByText(/harbor entrance/i)).toBeNull();
    });
  });

  it('restores EPUB highlights across font reflow, supports iframe text selection & independent loading when annotations fail', async () => {
    const user = userEvent.setup();
    const epubBook = {
      id: 'b-m8-epub',
      folder_id: null,
      title: 'The Keeper',
      original_filename: 'reflow.epub',
      author: 'Dogear',
      description: null,
      format: 'EPUB',
      page_count: null,
      has_cover: false,
      processing_status: 'READY',
      current_progress: 0,
      furthest_progress: 0,
      last_read_at: null,
      created_at: '2026-12-19T10:00:00Z',
      updated_at: '2026-12-19T10:00:00Z',
    };

    const existingEpubHighlight: HighlightItem = {
      id: 'hl-epub-1',
      book_id: epubBook.id,
      selected_text: 'The lighthouse keeper watches the tide turn.',
      anchor: {
        kind: 'epub',
        start_spine_ref: 'chapter.xhtml',
        end_spine_ref: 'chapter.xhtml',
        start_anchor: 'v1:chapter.xhtml:#p1:0:0.000000',
        end_anchor: 'v1:chapter.xhtml:#p1:60:0.010000',
        start_offset: 0,
        end_offset: 60,
        prefix_context: '',
        suffix_context: '',
      },
      color: 'orange',
      comment: 'Opening motif',
      created_at: '2026-12-19T09:00:00Z',
      updated_at: '2026-12-19T09:00:00Z',
    };

    let createdHighlightPayload: Record<string, unknown> | null = null;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-m8-epub' });
      }
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === `/api/v1/books/${epubBook.id}`) {
        return jsonResponse(epubBook);
      }
      if (url.pathname === `/api/v1/books/${epubBook.id}/outline`) {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === `/api/v1/books/${epubBook.id}/progress`) {
        return jsonResponse({
          book_id: epubBook.id,
          current_position: null,
          current_progress: 0,
          furthest_progress: 0,
          is_completed: false,
          completed_at: null,
          version: 0,
          last_read_at: null,
          updated_at: null,
        });
      }
      if (url.pathname === `/api/v1/books/${epubBook.id}/manifest`) {
        return jsonResponse({
          book_id: epubBook.id,
          title: 'The Keeper',
          author: 'Dogear',
          reading_direction: 'ltr',
          spine: [
            {
              position: 0,
              manifest_id: 'ch1',
              resource_id: 'res-ch1',
              href: '/api/v1/books/b-m8-epub/resources/res-ch1',
              source_reference: 'chapter.xhtml',
              media_type: 'application/xhtml+xml',
              linear: true,
              properties: [],
            },
          ],
          resources: [],
          toc: [],
        });
      }
      if (url.pathname === `/api/v1/books/${epubBook.id}/resources/res-ch1`) {
        return new Response(REFLOW_CHAPTER_XHTML, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      if (url.pathname === `/api/v1/books/${epubBook.id}/highlights`) {
        if (method === 'GET') {
          return jsonResponse({ items: [existingEpubHighlight], next_cursor: null });
        }
        if (method === 'POST') {
          createdHighlightPayload = JSON.parse(String(init?.body ?? '{}'));
          const body = createdHighlightPayload as {
            selected_text: string;
            anchor: HighlightItem['anchor'];
            color: HighlightItem['color'];
          };
          return jsonResponse(
            {
              id: 'hl-epub-2',
              book_id: epubBook.id,
              selected_text: body.selected_text,
              anchor: body.anchor,
              color: body.color,
              comment: null,
              created_at: '2026-12-19T12:10:00Z',
              updated_at: '2026-12-19T12:10:00Z',
            },
            201,
          );
        }
      }
      if (url.pathname === `/api/v1/books/${epubBook.id}/bookmarks`) {
        return jsonResponse({ error: { message: 'Bookmarks down' } }, 503);
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 500);
    });

    render(
      <AuthProvider>
        <ReaderView
          bookId={epubBook.id}
          initialBook={epubBook}
          onBack={vi.fn()}
        />
      </AuthProvider>,
    );

    const viewport = await screen.findByTestId('epub-viewport');
    const iframe = (await within(viewport).findByTitle(
      'The Keeper',
    )) as HTMLIFrameElement;

    // Even with /bookmarks returning 503, EPUB chapter and orange highlight <mark> render!
    await waitFor(() => {
      const mark = iframe.contentDocument?.querySelector(
        'mark[data-dogear-highlight-id="hl-epub-1"]',
      );
      expect(mark).not.toBeNull();
      expect(mark?.textContent).toContain(
        'The lighthouse keeper watches the tide turn.',
      );
    });

    // Increase font size triggering reflow -> <mark> survives on exact text
    await user.click(screen.getByRole('button', { name: /^appearance$/i }));
    const appearance = screen.getByRole('complementary', {
      name: /reader appearance/i,
    });
    await user.click(
      within(appearance).getByRole('button', { name: /increase font size/i }),
    );
    expect(
      iframe.contentDocument?.querySelector(
        'mark[data-dogear-highlight-id="hl-epub-1"]',
      )?.textContent,
    ).toContain('The lighthouse keeper watches the tide turn.');

    // Click existing <mark> -> opens Notebook editor on Opening motif
    const existingMark = iframe.contentDocument!.querySelector(
      'mark[data-dogear-highlight-id="hl-epub-1"]',
    )!;
    fireEvent.click(existingMark);
    const notebook = await screen.findByRole('complementary', {
      name: /reader notebook/i,
    });
    expect(
      (
        within(notebook).getByRole('textbox', {
          name: /highlight comment/i,
        }) as HTMLTextAreaElement
      ).value,
    ).toBe('Opening motif');

    // Select text on #p10 inside EPUB iframe and create new highlight
    const p10 = iframe.contentDocument!.getElementById('p10')!;
    const p10TextNode = p10.firstChild!;
    const iframeSel = iframe.contentDocument!.getSelection()!;
    const epubRange = iframe.contentDocument!.createRange();
    epubRange.setStart(p10TextNode, 0);
    epubRange.setEnd(p10TextNode, p10TextNode.textContent!.length);
    iframeSel.removeAllRanges();
    iframeSel.addRange(epubRange);
    fireEvent.mouseUp(iframe.contentDocument!);

    const selBar = await screen.findByRole('region', {
      name: /text selection actions/i,
    });
    await user.click(
      within(selBar).getByRole('button', { name: /highlight lavender/i }),
    );

    expect(createdHighlightPayload).toMatchObject({
      color: 'lavender',
      anchor: {
        kind: 'epub',
        start_spine_ref: 'chapter.xhtml',
        end_spine_ref: 'chapter.xhtml',
      },
    });
  });

  it('loads >100 highlights and >100 bookmarks across next_cursor independently of notebook filters and ignores stale pages', async () => {
    const user = userEvent.setup();
    const book = {
      id: 'b-m8-gt100',
      folder_id: null,
      title: 'Long Ledger',
      original_filename: 'ledger.pdf',
      author: 'Archivist',
      description: null,
      format: 'PDF',
      page_count: 4,
      has_cover: false,
      processing_status: 'READY',
      current_progress: 0,
      furthest_progress: 0,
      last_read_at: null,
      created_at: '2026-12-19T10:00:00Z',
      updated_at: '2026-12-19T10:00:00Z',
    };

    // 100 items on page 1 (all page 1 yellow) + 2 items on page 2 (page 0 pink #101 & mint #102)
    const hlPage1: HighlightItem[] = Array.from({ length: 100 }, (_, i) => ({
      id: `hl-p1-${i}`,
      book_id: book.id,
      selected_text: `Page 2 quote ${i}`,
      anchor: {
        kind: 'pdf',
        start_page_index: 1,
        end_page_index: 1,
        rects: [{ page_index: 1, x: 0.1, y: 0.1, width: 0.2, height: 0.02 }],
        start_offset: null,
        end_offset: null,
        prefix_context: '',
        suffix_context: '',
      },
      color: 'yellow',
      comment: null,
      created_at: '2026-12-19T10:00:00Z',
      updated_at: '2026-12-19T10:00:00Z',
    }));
    const hlPage2Item: HighlightItem = {
      id: 'hl-beyond-100',
      book_id: book.id,
      selected_text: 'Item 101 beyond first page',
      anchor: {
        kind: 'pdf',
        start_page_index: 0,
        end_page_index: 0,
        rects: [{ page_index: 0, x: 0.2, y: 0.3, width: 0.4, height: 0.03 }],
        start_offset: null,
        end_offset: null,
        prefix_context: '',
        suffix_context: '',
      },
      color: 'lavender',
      comment: 'Important >100 note',
      created_at: '2026-12-19T09:00:00Z',
      updated_at: '2026-12-19T09:00:00Z',
    };

    // 100 bookmarks on page 1 + 1 bookmark (#101) on page 0
    const bmPage1: BookmarkItem[] = Array.from({ length: 100 }, (_, i) => ({
      id: `bm-p1-${i}`,
      book_id: book.id,
      name: `Page 3 mark ${i}`,
      position: { kind: 'pdf', page_index: 2 },
      created_at: '2026-12-19T10:00:00Z',
      updated_at: '2026-12-19T10:00:00Z',
    }));
    const bmPage2Item: BookmarkItem = {
      id: 'bm-beyond-100',
      book_id: book.id,
      name: 'First page beyond 100',
      position: { kind: 'pdf', page_index: 0 },
      created_at: '2026-12-19T09:00:00Z',
      updated_at: '2026-12-19T09:00:00Z',
    };

    let holdLoadMoreResolver: ((res: Response) => void) | null = null;
    let loadMoreTriggerActive = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-gt100' });
      }
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === `/api/v1/books/${book.id}`) {
        return jsonResponse(book);
      }
      if (url.pathname === `/api/v1/books/${book.id}/outline`) {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === `/api/v1/books/${book.id}/content`) {
        return pdfRangeResponse(PDF_BYTES, null);
      }
      if (url.pathname === `/api/v1/books/${book.id}/progress`) {
        return jsonResponse({
          book_id: book.id,
          current_position: null,
          current_progress: 0,
          furthest_progress: 0,
          is_completed: false,
          completed_at: null,
          version: 0,
          last_read_at: null,
          updated_at: null,
        });
      }
      if (url.pathname === `/api/v1/books/${book.id}/highlights`) {
        const cursor = url.searchParams.get('cursor');
        const color = url.searchParams.get('color');
        const q = url.searchParams.get('q');
        if (color === 'pink') {
          return jsonResponse({ items: [], next_cursor: null });
        }
        if (cursor === 'hl-cur-2' && loadMoreTriggerActive && !color && !q) {
          return await new Promise<Response>((resolve) => {
            holdLoadMoreResolver = resolve;
          });
        }
        if (cursor === 'hl-cur-2') {
          return jsonResponse({ items: [hlPage2Item], next_cursor: null });
        }
        if (!color && !q) {
          return jsonResponse({ items: hlPage1, next_cursor: 'hl-cur-2' });
        }
        return jsonResponse({ items: [], next_cursor: null });
      }
      if (url.pathname === `/api/v1/books/${book.id}/bookmarks`) {
        const cursor = url.searchParams.get('cursor');
        const q = url.searchParams.get('q');
        if (q === 'nomatch') {
          return jsonResponse({ items: [], next_cursor: null });
        }
        if (cursor === 'bm-cur-2') {
          return jsonResponse({ items: [bmPage2Item], next_cursor: null });
        }
        return jsonResponse({ items: bmPage1, next_cursor: 'bm-cur-2' });
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 500);
    });

    render(
      <AuthProvider>
        <ReaderView bookId={book.id} initialBook={book} onBack={vi.fn()} />
      </AuthProvider>,
    );

    // Highlight #101 (page 0 lavender) renders on PDF page 1 and bookmark #101 marks page 1 as Bookmarked!
    expect(
      await screen.findByRole('button', {
        name: /highlight \(lavender\): item 101 beyond first page/i,
      }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /^bookmarked$/i }),
      ).toHaveAttribute('aria-pressed', 'true');
    });

    // Notebook count includes all >100 highlights + bookmarks (101 + 101 = 202)
    expect(
      screen.getByRole('button', { name: /notebook \(202\)/i }),
    ).toBeInTheDocument();

    // Filtering Notebook by 'nomatch' clears Notebook list, yet page 1 highlight #101 and Bookmarked state survive!
    await user.click(screen.getByRole('button', { name: /notebook \(202\)/i }));
    const notebook = await screen.findByRole('complementary', {
      name: /reader notebook/i,
    });
    // Start Load More in Notebook, then immediately switch filter to 'nomatch' -> late Load More page must be ignored!
    loadMoreTriggerActive = true;
    await user.click(
      within(notebook).getByRole('button', { name: /load more highlights/i }),
    );
    await user.type(
      within(notebook).getByRole('searchbox', {
        name: /filter highlights and bookmarks/i,
      }),
      'nomatch',
    );
    await user.click(within(notebook).getByRole('button', { name: /^filter$/i }));
    expect(
      await within(notebook).findByText(/no matching highlights\./i),
    ).toBeInTheDocument();

    loadMoreTriggerActive = false;
    (holdLoadMoreResolver as ((res: Response) => void) | null)?.(
      jsonResponse({ items: [hlPage2Item], next_cursor: null }),
    );
    expect(
      within(notebook).getByText(/no matching highlights\./i),
    ).toBeInTheDocument();

    // Reader canvas overlay #101 and toolbar Bookmarked toggle remain intact
    expect(
      screen.getByRole('button', {
        name: /highlight \(lavender\): item 101 beyond first page/i,
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /^bookmarked$/i }),
    ).toBeInTheDocument();

    // Clearing filter back to unfiltered MUST NOT truncate readerHighlights back to 100!
    await user.click(within(notebook).getByRole('button', { name: /^clear$/i }));
    expect(
      screen.getByRole('button', { name: /notebook \(202\)/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', {
        name: /highlight \(lavender\): item 101 beyond first page/i,
      }),
    ).toBeInTheDocument();
  });
});
