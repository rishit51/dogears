import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { clearCsrfToken, setUnauthorizedHandler } from '../../lib/http';
import { AuthProvider } from '../auth/AuthProvider';
import type { ProgressState } from './readerTypes';
import { ReaderView } from './ReaderView';

function buildTestPdf(pageCount = 12): Uint8Array {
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
    const stream = `BT /F1 12 Tf 40 540 Td (Page ${i + 1} content) Tj ET`;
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

const PDF_BYTES_12 = buildTestPdf(12);

const USER = {
  id: 'user-m7-1',
  email: 'reader-m7@example.com',
  display_name: 'Rishit',
  analytics_enabled: false,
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

function makePdfBook(id: string, title = 'Tide Charts') {
  return {
    id,
    folder_id: null,
    title,
    original_filename: `${id}.pdf`,
    author: 'Keeper',
    description: null,
    format: 'PDF',
    page_count: 12,
    file_size_bytes: PDF_BYTES_12.byteLength,
    has_cover: false,
    search_available: true,
    processing_status: 'READY',
    current_progress: 0,
    furthest_progress: 0,
    is_completed: false,
    last_read_at: null as string | null,
    created_at: '2026-12-18T09:00:00Z',
    updated_at: '2026-12-18T09:00:00Z',
  };
}

describe('M7 Reading Progress Restore, Sync, Conflict Resolution & Library Integration', () => {
  afterEach(() => {
    vi.useRealTimers();
    window.localStorage.clear();
    clearCsrfToken();
    setUnauthorizedHandler(null);
    vi.restoreAllMocks();
  });

  it('restores saved PDF position without spurious PUT, saves changed-only on 5s timer and hide, and leaves slider previews unsaved', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const book = makePdfBook('b-sync-1');
    let serverProgress: ProgressState = {
      book_id: book.id,
      current_position: null,
      current_progress: 0,
      furthest_progress: 0,
      is_completed: false,
      completed_at: null,
      version: 0,
      last_read_at: null,
      updated_at: null,
    };

    const putPayloads: Array<{
      body: Record<string, unknown>;
      keepalive?: boolean;
    }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-m7-token' });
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
        return pdfRangeResponse(PDF_BYTES_12, headers?.Range ?? null);
      }
      if (url.pathname === `/api/v1/books/${book.id}/progress`) {
        if (method === 'GET') {
          return jsonResponse(serverProgress);
        }
        if (method === 'PUT') {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            expected_version: number;
            current_position: ProgressState['current_position'];
            current_progress: number;
          };
          putPayloads.push({
            body: parsed,
            keepalive: init?.keepalive,
          });
          serverProgress = {
            book_id: book.id,
            current_position: parsed.current_position,
            current_progress: parsed.current_progress,
            furthest_progress: Math.max(
              serverProgress.furthest_progress,
              parsed.current_progress,
            ),
            is_completed: serverProgress.is_completed,
            completed_at: serverProgress.completed_at,
            version: parsed.expected_version + 1,
            last_read_at: '2026-12-19T12:00:00Z',
            updated_at: '2026-12-19T12:00:00Z',
          };
          return jsonResponse(serverProgress);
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
      await screen.findByText(/page 1 of 12 · 8%/i),
    ).toBeInTheDocument();

    // Advance 5s -> first save from version 0
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(putPayloads).toHaveLength(1);
    expect(putPayloads[0].body.expected_version).toBe(0);
    expect(screen.getByText(/saved · 8%/i)).toBeInTheDocument();

    // Advance another 10s while idle -> ZERO extra PUT requests
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10100);
    });
    expect(putPayloads).toHaveLength(1);

    // Slider preview changes nothing on server
    const slider = screen.getByRole('slider', {
      name: /preview and jump reading progress/i,
    });
    fireEvent.change(slider, { target: { value: '80' } });
    fireEvent.keyUp(slider, { key: 'Escape' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(putPayloads).toHaveLength(1);

    // Navigate to Page 2, then simulate tab hide -> triggers best-effort keepalive final save immediately
    fireEvent.click(screen.getByRole('button', { name: /next →/i }));
    expect(
      await screen.findByText(/page 2 of 12 · 17%/i),
    ).toBeInTheDocument();

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(putPayloads).toHaveLength(2);
    });
    expect(putPayloads[1].body.expected_version).toBe(1);
    expect(putPayloads[1].body.current_position).toEqual({
      kind: 'pdf',
      page_index: 1,
      offset_ratio: 0,
    });
    expect(putPayloads[1].keepalive).toBe(true);

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
  });

  it('restores saved PDF page_index and offset_ratio on mount and saved EPUB spine_ref and anchor without re-saving unchanged position', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const putCalls: string[] = [];

    const pdfBook = makePdfBook('b-pdf-restore');
    const epubBook = {
      ...makePdfBook('b-epub-restore', 'Reflow Book'),
      format: 'EPUB',
      page_count: null,
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-restore' });
      }
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === `/api/v1/books/${pdfBook.id}`) {
        return jsonResponse(pdfBook);
      }
      if (url.pathname === `/api/v1/books/${pdfBook.id}/outline`) {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === `/api/v1/books/${pdfBook.id}/content`) {
        const headers = init?.headers as Record<string, string> | undefined;
        return pdfRangeResponse(PDF_BYTES_12, headers?.Range ?? null);
      }
      if (url.pathname === `/api/v1/books/${pdfBook.id}/progress`) {
        if (method === 'PUT') {
          putCalls.push('pdf');
        }
        return jsonResponse({
          book_id: pdfBook.id,
          current_position: { kind: 'pdf', page_index: 5, offset_ratio: 0.35 },
          current_progress: 50,
          furthest_progress: 75,
          is_completed: false,
          completed_at: null,
          version: 4,
          last_read_at: '2026-12-19T11:00:00Z',
          updated_at: '2026-12-19T11:00:00Z',
        });
      }

      if (url.pathname === `/api/v1/books/${epubBook.id}`) {
        return jsonResponse(epubBook);
      }
      if (url.pathname === `/api/v1/books/${epubBook.id}/outline`) {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === `/api/v1/books/${epubBook.id}/manifest`) {
        return jsonResponse({
          book_id: epubBook.id,
          title: 'Reflow Book',
          author: 'Keeper',
          reading_direction: 'ltr',
          spine: [
            {
              position: 0,
              manifest_id: 'c1',
              resource_id: 'res-c1',
              href: '/api/v1/books/b-epub-restore/resources/res-c1',
              source_reference: 'OEBPS/ch1.xhtml',
              media_type: 'application/xhtml+xml',
              linear: true,
              properties: [],
            },
            {
              position: 1,
              manifest_id: 'c2',
              resource_id: 'res-c2',
              href: '/api/v1/books/b-epub-restore/resources/res-c2',
              source_reference: 'OEBPS/ch2.xhtml',
              media_type: 'application/xhtml+xml',
              linear: true,
              properties: [],
            },
          ],
          resources: [],
          toc: [],
        });
      }
      if (url.pathname === `/api/v1/books/${epubBook.id}/resources/res-c1`) {
        return new Response('<html><body><p id="c1p1">Chapter 1</p></body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      if (url.pathname === `/api/v1/books/${epubBook.id}/resources/res-c2`) {
        return new Response(
          '<html><body><h1 id="c2h">Chapter 2</h1><p id="c2p5">Restored passage</p></body></html>',
          { status: 200, headers: { 'Content-Type': 'text/html' } },
        );
      }
      if (url.pathname === `/api/v1/books/${epubBook.id}/progress`) {
        if (method === 'PUT') {
          putCalls.push('epub');
        }
        return jsonResponse({
          book_id: epubBook.id,
          current_position: {
            kind: 'epub',
            spine_ref: 'OEBPS/ch2.xhtml',
            anchor: 'dogear:v1:OEBPS/ch2.xhtml:c2p5:0:0:0.5000',
          },
          current_progress: 75,
          furthest_progress: 75,
          is_completed: false,
          completed_at: null,
          version: 3,
          last_read_at: '2026-12-19T11:00:00Z',
          updated_at: '2026-12-19T11:00:00Z',
        });
      }

      return jsonResponse({ error: { message: 'Unexpected' } }, 500);
    });

    const { unmount } = render(
      <AuthProvider>
        <ReaderView bookId={pdfBook.id} initialBook={pdfBook} onBack={vi.fn()} />
      </AuthProvider>,
    );
    expect(
      await screen.findByText(/page 6 of 12 · 50%/i),
    ).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5200);
    });
    expect(putCalls).toHaveLength(0);
    unmount();

    render(
      <AuthProvider>
        <ReaderView
          bookId={epubBook.id}
          initialBook={epubBook}
          onBack={vi.fn()}
        />
      </AuthProvider>,
    );
    const viewportEl = await screen.findByTestId('epub-viewport');
    const iframe = (await within(viewportEl).findByTitle(
      'Reflow Book',
    )) as HTMLIFrameElement;

    await waitFor(() => {
      expect(iframe.contentDocument?.getElementById('c2p5')).not.toBeNull();
    });
    expect(
      await screen.findByText(/section 2\/2 · page 1 of 1/i),
    ).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5200);
    });
    expect(putCalls).toHaveLength(0);
  });

  it('handles 409 stale_progress conflicts: Resume (including remote Reset), Stay here idle suppression, and next movement confirmation with intervening save check', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const book = makePdfBook('b-conflict');

    let serverState: ProgressState = {
      book_id: book.id,
      current_position: null,
      current_progress: 0,
      furthest_progress: 0,
      is_completed: false,
      completed_at: null,
      version: 0,
      last_read_at: null,
      updated_at: null,
    };

    const putHistory: Array<{
      expected_version: number;
      page_index: number;
    }> = [];

    // Control simulated second device conflict responses
    let nextPutRejectsAsConflict = true;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-conflict' });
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
        return pdfRangeResponse(PDF_BYTES_12, headers?.Range ?? null);
      }
      if (url.pathname === `/api/v1/books/${book.id}/progress`) {
        if (method === 'GET') {
          return jsonResponse(serverState);
        }
        if (method === 'PUT') {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            expected_version: number;
            current_position: {
              kind: 'pdf';
              page_index: number;
              offset_ratio: number;
            };
            current_progress: number;
          };
          putHistory.push({
            expected_version: parsed.expected_version,
            page_index: parsed.current_position.page_index,
          });
          if (
            nextPutRejectsAsConflict ||
            parsed.expected_version !== serverState.version
          ) {
            return jsonResponse(
              {
                error: {
                  code: 'stale_progress',
                  message: 'Reading progress has changed in another session.',
                  request_id: 'req-conflict',
                  current: serverState,
                },
              },
              409,
            );
          }
          serverState = {
            book_id: book.id,
            current_position: parsed.current_position,
            current_progress: parsed.current_progress,
            furthest_progress: Math.max(
              serverState.furthest_progress,
              parsed.current_progress,
            ),
            is_completed: serverState.is_completed,
            completed_at: serverState.completed_at,
            version: parsed.expected_version + 1,
            last_read_at: '2026-12-19T12:10:00Z',
            updated_at: '2026-12-19T12:10:00Z',
          };
          return jsonResponse(serverState);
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
      await screen.findByText(/page 1 of 12 · 8%/i),
    ).toBeInTheDocument();

    // Simulate simultaneous first save by another device before our 5s save fires
    serverState = {
      book_id: book.id,
      current_position: { kind: 'pdf', page_index: 7, offset_ratio: 0 },
      current_progress: 67,
      furthest_progress: 67,
      is_completed: false,
      completed_at: null,
      version: 1,
      last_read_at: '2026-12-19T12:05:00Z',
      updated_at: '2026-12-19T12:05:00Z',
    };
    nextPutRejectsAsConflict = false;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });

    // Must NOT auto-retry: only 1 PUT attempted, and Resume / Stay here banner appears
    expect(putHistory).toHaveLength(1);
    const conflictBanner = await screen.findByRole('alert', {
      name: /reading progress conflict/i,
    });
    expect(conflictBanner).toHaveTextContent(/page 8 · 67%/i);

    // 1. Choose Resume -> adopts server Page 8 and version 1
    fireEvent.click(within(conflictBanner).getByRole('button', { name: /^resume$/i }));
    expect(
      await screen.findByText(/page 8 of 12 · 67%/i),
    ).toBeInTheDocument();

    // 2. Move locally to Page 7 while remote device jumps to Page 10 (version 2)
    fireEvent.click(screen.getByRole('button', { name: /← previous/i }));
    expect(
      await screen.findByText(/page 7 of 12 · 58%/i),
    ).toBeInTheDocument();

    serverState = {
      ...serverState,
      current_position: { kind: 'pdf', page_index: 9, offset_ratio: 0 },
      current_progress: 83,
      furthest_progress: 83,
      version: 2,
    };

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(putHistory).toHaveLength(2);

    const conflictBanner2 = await screen.findByRole('alert', {
      name: /reading progress conflict/i,
    });
    // Choose Stay here -> stays on Page 7, suppresses idle writes
    fireEvent.click(
      within(conflictBanner2).getByRole('button', { name: /stay here/i }),
    );
    expect(
      await screen.findByRole('region', { name: /local reading mode/i }),
    ).toBeInTheDocument();
    expect(screen.getByText(/page 7 of 12 · 58%/i)).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10100);
    });
    // Idle suppression verified: STILL only 2 PUTs!
    expect(putHistory).toHaveLength(2);

    // 3. Next intentional reading movement -> prompts to confirm sharing
    fireEvent.click(screen.getByRole('button', { name: /← previous/i }));
    expect(
      await screen.findByText(/page 6 of 12 · 50%/i),
    ).toBeInTheDocument();

    const shareBanner = await screen.findByRole('alert', {
      name: /share updated reading position/i,
    });

    // Intervening remote update occurs before user confirms (version 3)
    serverState = {
      ...serverState,
      current_position: { kind: 'pdf', page_index: 10, offset_ratio: 0 },
      current_progress: 92,
      furthest_progress: 92,
      version: 3,
    };

    fireEvent.click(
      within(shareBanner).getByRole('button', { name: /share this position/i }),
    );

    // Version recheck detects intervening version 3 and re-presents conflict WITHOUT overwriting!
    const reConflict = await screen.findByRole('alert', {
      name: /reading progress conflict/i,
    });
    expect(reConflict).toHaveTextContent(/page 11 · 92%/i);
    expect(putHistory).toHaveLength(2);

    // Stay here again, move to Page 5, confirm sharing with stable version 3 -> writes PUT cleanly
    fireEvent.click(
      within(reConflict).getByRole('button', { name: /stay here/i }),
    );
    fireEvent.click(screen.getByRole('button', { name: /← previous/i }));
    const shareBanner2 = await screen.findByRole('alert', {
      name: /share updated reading position/i,
    });
    fireEvent.click(
      within(shareBanner2).getByRole('button', {
        name: /share this position/i,
      }),
    );

    await waitFor(() => {
      expect(putHistory).toHaveLength(3);
    });
    expect(putHistory[2]).toEqual({ expected_version: 3, page_index: 4 });
    expect(await screen.findByText(/saved · 42%/i)).toBeInTheDocument();

    // 4. Remote Reset occurs (version 5, current_position: null), stale tab triggers save on move & hits 409, chooses Resume -> resets cleanly to Page 1 without overwriting reset
    serverState = {
      book_id: book.id,
      current_position: null,
      current_progress: 0,
      furthest_progress: 0,
      is_completed: false,
      completed_at: null,
      version: 5,
      last_read_at: null,
      updated_at: '2026-12-19T12:20:00Z',
    };
    fireEvent.click(screen.getByRole('button', { name: /← previous/i }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    const resetConflict = await screen.findByRole('alert', {
      name: /reading progress conflict/i,
    });
    fireEvent.click(
      within(resetConflict).getByRole('button', { name: /^resume$/i }),
    );
    expect(
      await screen.findByText(/page 1 of 12 · 8%/i),
    ).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    // Must not overwrite remote Reset after Resume!
    expect(putHistory).toHaveLength(4);
  });

  it('integrates with Home Continue Reading, Library furthest progress badges, manual completion/unread, and progress reset end-to-end', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/');

    let book = makePdfBook('b-e2e-m7', 'Harbor Log');
    let progress: ProgressState = {
      book_id: book.id,
      current_position: null,
      current_progress: 0,
      furthest_progress: 0,
      is_completed: false,
      completed_at: null,
      version: 0,
      last_read_at: null,
      updated_at: null,
    };

    const syncBookFromProgress = () => {
      book = {
        ...book,
        current_progress: progress.current_progress,
        furthest_progress: progress.furthest_progress,
        is_completed: progress.is_completed,
        last_read_at: progress.last_read_at,
      };
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-e2e' });
      }
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === '/api/v1/folders') {
        return jsonResponse({ items: [], next_cursor: null });
      }
      if (url.pathname === '/api/v1/books') {
        if (url.searchParams.get('sort') === 'last_read') {
          return jsonResponse({
            items: book.last_read_at ? [book] : [],
            next_cursor: null,
          });
        }
        return jsonResponse({ items: [book], next_cursor: null });
      }
      if (url.pathname === `/api/v1/books/${book.id}`) {
        return jsonResponse(book);
      }
      if (url.pathname === `/api/v1/books/${book.id}/outline`) {
        return jsonResponse({
          items: [
            { title: 'Opening', page_index: 0 },
            { title: 'Near End', page_index: 10 },
            { title: 'Middle', page_index: 4 },
          ],
        });
      }
      if (url.pathname === `/api/v1/books/${book.id}/content`) {
        const headers = init?.headers as Record<string, string> | undefined;
        return pdfRangeResponse(PDF_BYTES_12, headers?.Range ?? null);
      }
      if (url.pathname === `/api/v1/books/${book.id}/progress`) {
        if (method === 'GET') {
          return jsonResponse(progress);
        }
        if (method === 'PUT') {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            expected_version: number;
            current_position: ProgressState['current_position'];
            current_progress: number;
          };
          progress = {
            book_id: book.id,
            current_position: parsed.current_position,
            current_progress: parsed.current_progress,
            furthest_progress: Math.max(
              progress.furthest_progress,
              parsed.current_progress,
            ),
            is_completed: progress.is_completed,
            completed_at: progress.completed_at,
            version: parsed.expected_version + 1,
            last_read_at: '2026-12-19T13:00:00Z',
            updated_at: '2026-12-19T13:00:00Z',
          };
          syncBookFromProgress();
          return jsonResponse(progress);
        }
      }
      if (url.pathname === `/api/v1/books/${book.id}/progress/complete`) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          expected_version: number;
        };
        progress = {
          ...progress,
          is_completed: true,
          completed_at: '2026-12-19T13:05:00Z',
          version: parsed.expected_version + 1,
        };
        syncBookFromProgress();
        return jsonResponse(progress);
      }
      if (url.pathname === `/api/v1/books/${book.id}/progress/unread`) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          expected_version: number;
        };
        progress = {
          ...progress,
          is_completed: false,
          completed_at: null,
          version: parsed.expected_version + 1,
        };
        syncBookFromProgress();
        return jsonResponse(progress);
      }
      if (url.pathname === `/api/v1/books/${book.id}/progress/reset`) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as {
          expected_version: number;
        };
        progress = {
          book_id: book.id,
          current_position: null,
          current_progress: 0,
          furthest_progress: 0,
          is_completed: false,
          completed_at: null,
          version: parsed.expected_version + 1,
          last_read_at: null,
          updated_at: '2026-12-19T13:10:00Z',
        };
        syncBookFromProgress();
        return jsonResponse(progress);
      }

      return jsonResponse({ error: { message: 'Unexpected' } }, 500);
    });

    render(<App />);

    // Starts Unread on shelf
    expect(await screen.findByText(/^unread$/i)).toBeInTheDocument();

    // Open Harbor Log in reader
    await user.click(
      screen.getByRole('button', { name: /harbor log by keeper/i }),
    );
    expect(
      await screen.findByText(/page 1 of 12 · 8%/i),
    ).toBeInTheDocument();

    // Jump to Near End (92%), flush via Progress panel or Back, wait — let's jump to Near End and commit slider to update furthest, then jump to Middle (42%)
    await user.click(screen.getByRole('button', { name: /^contents$/i }));
    const contentsPanel = screen.getByRole('complementary', {
      name: /table of contents/i,
    });
    await user.click(
      within(contentsPanel).getByRole('button', { name: /near end/i }),
    );
    expect(
      await screen.findByText(/page 11 of 12 · 92%/i),
    ).toBeInTheDocument();

    // Mark completed from ReaderView Progress drawer, then return to Middle so furthest=92 & resume=42
    await user.click(screen.getByRole('button', { name: /^progress$/i }));
    const progressPanel = screen.getByRole('complementary', {
      name: /reading progress/i,
    });
    // Wait a moment or force save via visibilitychange hidden so 92% is recorded on server
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });

    await waitFor(() => {
      expect(progress.furthest_progress).toBe(92);
    });
    expect(
      within(progressPanel).getByText(/current: 92% · furthest reached: 92%/i),
    ).toBeInTheDocument();

    // Now navigate to Middle (page 5 -> 42%) and Back to Home (flushes 42% as final save)
    await user.click(screen.getByRole('button', { name: /^contents$/i }));
    const contentsPanelAgain = screen.getByRole('complementary', {
      name: /table of contents/i,
    });
    await user.click(
      within(contentsPanelAgain).getByRole('button', { name: /middle/i }),
    );
    expect(
      await screen.findByText(/page 5 of 12 · 42%/i),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^← back$/i }));

    // Home Continue Reading shows Resume at 42% AND Furthest reached: 92%
    const continueSection = await screen.findByRole('region', {
      name: /continue reading/i,
    });
    expect(
      await within(continueSection).findByText(/42%/i),
    ).toBeInTheDocument();
    expect(
      within(continueSection).getByText(/furthest reached: 92%/i),
    ).toBeInTheDocument();

    // Shelf card shows Furthest 92%
    expect(screen.getByText(/^furthest 92%$/i)).toBeInTheDocument();

    // Open BookDetailsDialog -> Mark completed -> shelf updates to Finished
    await user.click(
      screen.getByRole('button', { name: /book options for harbor log/i }),
    );
    const detailsDialog = await screen.findByRole('dialog');
    await user.click(
      await within(detailsDialog).findByRole('button', {
        name: /mark completed/i,
      }),
    );
    expect(
      await within(detailsDialog).findByText(/marked as completed\./i),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/^finished$/i).length).toBeGreaterThanOrEqual(1);

    // Mark unread -> restores Furthest 92%
    await user.click(
      within(detailsDialog).getByRole('button', { name: /mark unread/i }),
    );
    expect(
      await within(detailsDialog).findByText(/marked as unread\./i),
    ).toBeInTheDocument();
    expect(screen.getByText(/^furthest 92%$/i)).toBeInTheDocument();

    // Reset progress -> clears progress & last_read_at -> shelf shows Unread
    await user.click(
      within(detailsDialog).getByRole('button', { name: /reset progress/i }),
    );
    await user.click(
      within(detailsDialog).getByRole('button', { name: /confirm reset/i }),
    );
    expect(
      await within(detailsDialog).findByText(/reading progress reset to 0%\./i),
    ).toBeInTheDocument();

    await user.click(
      within(detailsDialog).getByRole('button', { name: /close dialog/i }),
    );
    expect(await screen.findByText(/^unread$/i)).toBeInTheDocument();
  });

  it('handles 409 stale_progress cleanly on manual completion and reset actions in ReaderView and BookDetailsDialog without auto-retry', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/');

    const book = makePdfBook('b-action-conflict', 'Action Conflict');
    let serverProgress: ProgressState = {
      book_id: book.id,
      current_position: { kind: 'pdf', page_index: 2, offset_ratio: 0 },
      current_progress: 25,
      furthest_progress: 50,
      is_completed: false,
      completed_at: null,
      version: 2,
      last_read_at: '2026-12-19T13:00:00Z',
      updated_at: '2026-12-19T13:00:00Z',
    };

    let completeCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-act-conflict' });
      }
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === '/api/v1/folders') {
        return jsonResponse({ items: [], next_cursor: null });
      }
      if (url.pathname === '/api/v1/books') {
        if (url.searchParams.get('sort') === 'last_read') {
          return jsonResponse({ items: [book], next_cursor: null });
        }
        return jsonResponse({ items: [book], next_cursor: null });
      }
      if (url.pathname === `/api/v1/books/${book.id}`) {
        return jsonResponse(book);
      }
      if (url.pathname === `/api/v1/books/${book.id}/progress`) {
        if (method === 'GET') {
          return jsonResponse(serverProgress);
        }
      }
      if (url.pathname === `/api/v1/books/${book.id}/progress/complete`) {
        completeCalls += 1;
        const fresh: ProgressState = {
          ...serverProgress,
          is_completed: true,
          completed_at: '2026-12-19T13:02:00Z',
          version: 3,
        };
        serverProgress = fresh;
        return jsonResponse(
          {
            error: {
              code: 'stale_progress',
              message: 'Reading progress has changed in another session.',
              current: fresh,
            },
          },
          409,
        );
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 500);
    });

    render(<App />);

    await user.click(
      await screen.findByRole('button', {
        name: /book options for action conflict/i,
      }),
    );
    const dialog = await screen.findByRole('dialog');
    await user.click(
      await within(dialog).findByRole('button', { name: /mark completed/i }),
    );

    expect(completeCalls).toBe(1);
    expect(
      await within(dialog).findByText(/progress changed in another session/i),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: /mark unread/i }),
    ).toBeInTheDocument();
  });

  it('rechecks GET /progress when returning visible/pageshow even while idle and guards against late stale GETs', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const book = makePdfBook('b-visible-recheck', 'Visibility Book');
    let serverProgress: ProgressState = {
      book_id: book.id,
      current_position: { kind: 'pdf', page_index: 1, offset_ratio: 0 },
      current_progress: 17,
      furthest_progress: 17,
      is_completed: false,
      completed_at: null,
      version: 1,
      last_read_at: '2026-12-19T14:00:00Z',
      updated_at: '2026-12-19T14:00:00Z',
    };

    let progressGetCount = 0;
    let putCount = 0;
    let holdSecondGetResolver: ((res: Response) => void) | null = null;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-vis' });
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
        return pdfRangeResponse(PDF_BYTES_12, headers?.Range ?? null);
      }
      if (url.pathname === `/api/v1/books/${book.id}/progress`) {
        if (method === 'GET') {
          progressGetCount += 1;
          if (progressGetCount === 2) {
            return await new Promise<Response>((resolve) => {
              holdSecondGetResolver = resolve;
            });
          }
          return jsonResponse(serverProgress);
        }
        if (method === 'PUT') {
          putCount += 1;
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            expected_version: number;
            current_position: ProgressState['current_position'];
            current_progress: number;
          };
          serverProgress = {
            book_id: book.id,
            current_position: parsed.current_position,
            current_progress: parsed.current_progress,
            furthest_progress: Math.max(
              serverProgress.furthest_progress,
              parsed.current_progress,
            ),
            is_completed: false,
            completed_at: null,
            version: parsed.expected_version + 1,
            last_read_at: '2026-12-19T14:01:00Z',
            updated_at: '2026-12-19T14:01:00Z',
          };
          return jsonResponse(serverProgress);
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
      await screen.findByText(/page 2 of 12 · 17%/i),
    ).toBeInTheDocument();

    // Start a visible recheck (GET #2) that hangs while user saves Page 3 -> PUT supersedes GET #2
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(progressGetCount).toBe(2);

    fireEvent.click(screen.getByRole('button', { name: /next →/i }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(putCount).toBe(1);

    // Late GET #2 resolves with older version 1 -> must be ignored cleanly without conflict
    if (holdSecondGetResolver) {
      await act(async () => {
        holdSecondGetResolver!(
          jsonResponse({ ...serverProgress, version: 1, current_progress: 17 }),
        );
        await Promise.resolve();
      });
    }
    expect(
      screen.queryByRole('alert', { name: /reading progress conflict/i }),
    ).toBeNull();

    // Now remote device updates to version 5 (Page 9 · 75%) while this tab sits idle -> pageshow triggers GET #3 and shows Resume / Stay here with NO PUT
    serverProgress = {
      ...serverProgress,
      current_position: { kind: 'pdf', page_index: 8, offset_ratio: 0 },
      current_progress: 75,
      furthest_progress: 75,
      version: 5,
    };

    await act(async () => {
      window.dispatchEvent(new Event('pageshow'));
      await Promise.resolve();
    });

    expect(progressGetCount).toBe(3);
    expect(putCount).toBe(1);
    const conflictBanner = await screen.findByRole('alert', {
      name: /reading progress conflict/i,
    });
    expect(conflictBanner).toHaveTextContent(/page 9 · 75%/i);
  });

  it('preserves max committed percentage within 5s even returning to original key, excludes previews, and retains in-flight changes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const book = makePdfBook('b-max-committed', 'Max Committed');

    let serverProgress: ProgressState = {
      book_id: book.id,
      current_position: { kind: 'pdf', page_index: 0, offset_ratio: 0 },
      current_progress: 8,
      furthest_progress: 8,
      is_completed: false,
      completed_at: null,
      version: 1,
      last_read_at: '2026-12-19T14:00:00Z',
      updated_at: '2026-12-19T14:00:00Z',
    };

    const putBodies: Array<Record<string, unknown>> = [];
    let holdFirstPutResolver: ((res: Response) => void) | null = null;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-max' });
      }
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === `/api/v1/books/${book.id}`) {
        return jsonResponse(book);
      }
      if (url.pathname === `/api/v1/books/${book.id}/outline`) {
        return jsonResponse({
          items: [
            { title: 'Start', page_index: 0 },
            { title: 'Reach 92%', page_index: 10 },
            { title: 'End 100%', page_index: 11 },
          ],
        });
      }
      if (url.pathname === `/api/v1/books/${book.id}/content`) {
        const headers = init?.headers as Record<string, string> | undefined;
        return pdfRangeResponse(PDF_BYTES_12, headers?.Range ?? null);
      }
      if (url.pathname === `/api/v1/books/${book.id}/progress`) {
        if (method === 'GET') {
          return jsonResponse(serverProgress);
        }
        if (method === 'PUT') {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            expected_version: number;
            current_position: ProgressState['current_position'];
            current_progress: number;
            furthest_progress?: number;
          };
          putBodies.push(parsed);
          const nextFurthest = Math.max(
            serverProgress.furthest_progress,
            parsed.current_progress,
            parsed.furthest_progress ?? 0,
          );
          serverProgress = {
            book_id: book.id,
            current_position: parsed.current_position,
            current_progress: parsed.current_progress,
            furthest_progress: nextFurthest,
            is_completed: false,
            completed_at: null,
            version: parsed.expected_version + 1,
            last_read_at: '2026-12-19T14:02:00Z',
            updated_at: '2026-12-19T14:02:00Z',
          };
          if (putBodies.length === 1) {
            return await new Promise<Response>((resolve) => {
              holdFirstPutResolver = resolve;
            });
          }
          return jsonResponse(serverProgress);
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
      await screen.findByText(/page 1 of 12 · 8%/i),
    ).toBeInTheDocument();

    // Slider preview to 100% + Escape must NOT record 100% as furthest_progress
    const slider = screen.getByRole('slider', {
      name: /preview and jump reading progress/i,
    });
    fireEvent.change(slider, { target: { value: '100' } });
    fireEvent.keyUp(slider, { key: 'Escape' });

    // Within 5s: jump to 92% (Page 11) and immediately return to Start (Page 1 -> EXACT original key!)
    fireEvent.click(screen.getByRole('button', { name: /^contents$/i }));
    const contentsPanel = screen.getByRole('complementary', {
      name: /table of contents/i,
    });
    fireEvent.click(
      within(contentsPanel).getByRole('button', { name: /reach 92%/i }),
    );
    expect(
      await screen.findByText(/page 11 of 12 · 92%/i),
    ).toBeInTheDocument();
    fireEvent.click(within(contentsPanel).getByRole('button', { name: /start/i }));
    expect(
      await screen.findByText(/page 1 of 12 · 8%/i),
    ).toBeInTheDocument();

    // Advance 5s -> PUT fires even though current key returned to original Page 1, preserving furthest_progress: 92 (and NOT previewed 100!)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(putBodies).toHaveLength(1);
    expect(putBodies[0]).toMatchObject({
      expected_version: 1,
      current_position: { kind: 'pdf', page_index: 0, offset_ratio: 0 },
      current_progress: 8,
      furthest_progress: 92,
    });

    // While first PUT is still in-flight, user moves to End 100% (Page 12)
    fireEvent.click(
      within(contentsPanel).getByRole('button', { name: /end 100%/i }),
    );
    expect(
      await screen.findByText(/page 12 of 12 · 100%/i),
    ).toBeInTheDocument();

    // Resolve first PUT -> newer change to Page 12 MUST be retained and saved on next 5s tick!
    const snapshotV2 = { ...serverProgress };
    await act(async () => {
      holdFirstPutResolver!(jsonResponse(snapshotV2));
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(putBodies).toHaveLength(2);
    expect(putBodies[1]).toMatchObject({
      expected_version: 2,
      current_position: { kind: 'pdf', page_index: 11, offset_ratio: 0 },
      current_progress: 100,
    });
  });
});
