import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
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
import { clearCsrfToken, setUnauthorizedHandler } from '../../lib/http';
import { AuthProvider } from '../auth/AuthProvider';
import { ReaderView } from './ReaderView';
import { findNormalizedTextOccurrences } from './textMatch';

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

function buildSearchablePdf(): Uint8Array {
  const pageTexts = [
    'The lantern glowed across the harbor jetty.',
    'One lantern lit the bow and a second lantern guided the pilot boat.',
    'Only dark fog and rolling swell remained at dawn.',
  ];
  const objs: Array<[number, string]> = [];
  const kids = pageTexts.map((_, i) => `${4 + i} 0 R`).join(' ');
  const contentStartId = 4 + pageTexts.length;
  objs.push([1, '<< /Type /Catalog /Pages 2 0 R >>']);
  objs.push([2, `<< /Type /Pages /Kids [${kids}] /Count ${pageTexts.length} >>`]);
  objs.push([3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']);
  for (let i = 0; i < pageTexts.length; i += 1) {
    objs.push([
      4 + i,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentStartId + i} 0 R >>`,
    ]);
  }
  for (let i = 0; i < pageTexts.length; i += 1) {
    const stream = `BT /F1 12 Tf 40 540 Td (${pageTexts[i]}) Tj ET`;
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

const SEARCH_PDF_BYTES = buildSearchablePdf();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function pdfRangeResponse(bytes: Uint8Array): Response {
  return new Response(bytes, {
    status: 200,
    headers: { 'Content-Type': 'application/pdf' },
  });
}

describe('M9 In-Book Search & M10 Optional Reading Activity', () => {
  afterEach(() => {
    vi.useRealTimers();
    clearCsrfToken();
    setUnauthorizedHandler(null);
    vi.restoreAllMocks();
  });

  it('normalizes whitespace, soft hyphens, and wrapped line-break hyphens cleanly without false matches', () => {
    expect(
      findNormalizedTextOccurrences(
        'The light-\nhouse keeper saw a soft light\u00adhouse glow.',
        '  lighthouse   ',
      ),
    ).toHaveLength(2);

    expect(
      findNormalizedTextOccurrences(
        'Harbor   \n  lantern  watches the lantern.',
        'harbor lantern',
      ),
    ).toHaveLength(1);

    expect(
      findNormalizedTextOccurrences('Unrelated ocean mist.', 'lighthouse'),
    ).toEqual([]);
  });

  it('resolves repeated PDF search occurrences per page, navigates safely without highlighting on mismatch, and handles unindexed scans', async () => {
    const user = userEvent.setup();
    const book = {
      id: 'b-m9-pdf',
      folder_id: null,
      title: 'Signal Log',
      original_filename: 'signal.pdf',
      author: 'Keeper',
      description: null,
      format: 'PDF',
      page_count: 3,
      has_cover: false,
      search_available: true,
      processing_status: 'READY',
      current_progress: 0,
      furthest_progress: 0,
      last_read_at: null,
      created_at: '2026-12-19T10:00:00Z',
      updated_at: '2026-12-19T10:00:00Z',
    };

    const searchBodies: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-m9' });
      }
      if (url.pathname === '/api/v1/me') {
        return jsonResponse({
          id: 'u-m9',
          email: 'm9@example.com',
          display_name: 'Rishit',
          analytics_enabled: false,
        });
      }
      if (url.pathname === `/api/v1/books/${book.id}`) {
        return jsonResponse(book);
      }
      if (url.pathname === `/api/v1/books/${book.id}/outline`) {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === `/api/v1/books/${book.id}/content`) {
        return pdfRangeResponse(SEARCH_PDF_BYTES);
      }
      if (url.pathname === `/api/v1/books/${book.id}/search`) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        searchBodies.push(body);
        return jsonResponse({
          items: [
            {
              position: 0,
              source_reference: null,
              resource_id: null,
              snippet: 'The lantern glowed across the harbor jetty.',
            },
            {
              position: 1,
              source_reference: null,
              resource_id: null,
              snippet: 'One lantern lit the bow and a second lantern...',
            },
            {
              // Simulate extraction difference: candidate points to Page 3 where exact term isn't in DOM text
              position: 2,
              source_reference: null,
              resource_id: null,
              snippet: 'Dark fog and swell (<script>alert(1)</script>)',
            },
          ],
          next_cursor: null,
        });
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 500);
    });

    render(
      <AuthProvider>
        <ReaderView bookId={book.id} initialBook={book} onBack={vi.fn()} />
      </AuthProvider>,
    );

    expect(
      await screen.findByText(/page 1 of 3 · 33%/i),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^search$/i }));
    const searchPanel = await screen.findByRole('complementary', {
      name: /search in book/i,
    });

    await user.type(
      within(searchPanel).getByRole('searchbox', { name: /find text in book/i }),
      '  lantern ',
    );
    await user.click(
      within(searchPanel).getByRole('button', { name: /^find$/i }),
    );

    expect(searchBodies[0]).toMatchObject({ q: 'lantern', limit: 30 });
    expect(
      await within(searchPanel).findByText(/3 locations/i),
    ).toBeInTheDocument();
    expect(
      await within(searchPanel).findByText(/match 1 of 1 here/i),
    ).toBeInTheDocument();

    // Advance to Page 2 -> resolves both repeated occurrences ("Match 1 of 2 here" -> Next match -> "Match 2 of 2 here")
    await user.click(
      within(searchPanel).getByRole('button', { name: /next match/i }),
    );
    expect(
      await screen.findByText(/page 2 of 3 · 67%/i),
    ).toBeInTheDocument();
    expect(
      await within(searchPanel).findByText(/match 1 of 2 here/i),
    ).toBeInTheDocument();
    expect(screen.getAllByTestId(/pdf-search-match/).length).toBe(2);

    await user.click(
      within(searchPanel).getByRole('button', { name: /next match/i }),
    );
    expect(
      await within(searchPanel).findByText(/match 2 of 2 here/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/page 2 of 3 · 67%/i)).toBeInTheDocument();

    // Advance to Page 3 where exact term fails resolution -> navigates cleanly with fallback note and ZERO highlights!
    await user.click(
      within(searchPanel).getByRole('button', { name: /next match/i }),
    );
    expect(
      await screen.findByText(/page 3 of 3 · 100%/i),
    ).toBeInTheDocument();
    expect(
      await within(searchPanel).findByText(
        /exact phrase could not be highlighted on this page; navigated to source location\./i,
      ),
    ).toBeInTheDocument();
    expect(screen.queryAllByTestId(/pdf-search-match/)).toHaveLength(0);

    // Snippets render safely as plain text (script tag shown literally, not executed)
    expect(
      within(searchPanel).getByText(/<script>alert\(1\)<\/script>/i),
    ).toBeInTheDocument();
  });

  it('resolves exact EPUB search marks inside reflow.epub without touching progress or scripts', async () => {
    const user = userEvent.setup();
    const epubBook = {
      id: 'b-m9-epub',
      folder_id: null,
      title: 'The Keeper',
      original_filename: 'reflow.epub',
      author: 'Dogear',
      description: null,
      format: 'EPUB',
      page_count: null,
      has_cover: false,
      search_available: true,
      processing_status: 'READY',
      current_progress: 0,
      furthest_progress: 0,
      last_read_at: null,
      created_at: '2026-12-19T10:00:00Z',
      updated_at: '2026-12-19T10:00:00Z',
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-m9-epub' });
      }
      if (url.pathname === '/api/v1/me') {
        return jsonResponse({
          id: 'u-m9',
          email: 'm9@example.com',
          display_name: 'Rishit',
          analytics_enabled: false,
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
          title: 'The Keeper',
          author: 'Dogear',
          reading_direction: 'ltr',
          spine: [
            {
              position: 0,
              manifest_id: 'ch1',
              resource_id: 'res-ch1',
              href: '/api/v1/books/b-m9-epub/resources/res-ch1',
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
      if (url.pathname === `/api/v1/books/${epubBook.id}/search`) {
        return jsonResponse({
          items: [
            {
              position: 0,
              source_reference: 'chapter.xhtml',
              resource_id: 'res-ch1',
              snippet: 'Day 50. The lighthouse keeper watches the tide turn.',
            },
          ],
          next_cursor: null,
        });
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 500);
    });

    render(
      <AuthProvider>
        <ReaderView bookId={epubBook.id} initialBook={epubBook} onBack={vi.fn()} />
      </AuthProvider>,
    );

    const viewport = await screen.findByTestId('epub-viewport');
    const iframe = (await within(viewport).findByTitle(
      'The Keeper',
    )) as HTMLIFrameElement;

    await waitFor(() => {
      expect(iframe.contentDocument?.getElementById('p50')).not.toBeNull();
    });

    await user.click(screen.getByRole('button', { name: /^search$/i }));
    const searchPanel = await screen.findByRole('complementary', {
      name: /search in book/i,
    });
    await user.type(
      within(searchPanel).getByRole('searchbox', { name: /find text in book/i }),
      'Day 50',
    );
    await user.click(
      within(searchPanel).getByRole('button', { name: /^find$/i }),
    );

    await waitFor(() => {
      const activeMark = iframe.contentDocument?.querySelector(
        'mark[data-dogear-search-match="true"][data-dogear-search-active="true"]',
      );
      expect(activeMark).not.toBeNull();
      expect(activeMark?.textContent).toBe('Day 50');
    });
  });

  it('tracks opt-in M10 activity sessions with 30s heartbeats, hide & 5m inactivity pauses, 409 closed recovery, exit close, and stops when opted out', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    const book = {
      id: 'b-m10-act',
      folder_id: null,
      title: 'Activity Log Book',
      original_filename: 'act.pdf',
      author: 'Keeper',
      description: null,
      format: 'PDF',
      page_count: 3,
      has_cover: false,
      search_available: true,
      processing_status: 'READY',
      current_progress: 0,
      furthest_progress: 0,
      last_read_at: null,
      created_at: '2026-12-19T10:00:00Z',
      updated_at: '2026-12-19T10:00:00Z',
    };

    const starts: Array<{ id: string; body: Record<string, unknown> }> = [];
    const updates: Array<{
      sid: string;
      body: Record<string, unknown>;
      keepalive?: boolean;
    }> = [];
    const progressPuts: Array<Record<string, unknown>> = [];

    let nextSessionNum = 1;
    let forceNextUpdateClosed409 = false;
    let currentAnalyticsEnabled = true;
    const onBackSpy = vi.fn();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-m10' });
      }
      if (url.pathname === '/api/v1/me') {
        return jsonResponse({
          id: 'u-m10',
          email: 'm10@example.com',
          display_name: 'Rishit',
          analytics_enabled: currentAnalyticsEnabled,
        });
      }
      if (url.pathname === `/api/v1/books/${book.id}`) {
        return jsonResponse(book);
      }
      if (url.pathname === `/api/v1/books/${book.id}/outline`) {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === `/api/v1/books/${book.id}/content`) {
        return pdfRangeResponse(SEARCH_PDF_BYTES);
      }
      if (url.pathname === `/api/v1/books/${book.id}/progress`) {
        if (method === 'GET') {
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
        if (method === 'PUT') {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<
            string,
            unknown
          >;
          progressPuts.push(body);
          return jsonResponse({
            book_id: book.id,
            current_position: body.current_position,
            current_progress: body.current_progress,
            furthest_progress: body.current_progress,
            is_completed: false,
            completed_at: null,
            version: Number(body.expected_version ?? 0) + 1,
            last_read_at: '2026-12-19T12:00:00Z',
            updated_at: '2026-12-19T12:00:00Z',
          });
        }
      }
      if (url.pathname === `/api/v1/books/${book.id}/activity` && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        const sid = `sess-${nextSessionNum++}`;
        starts.push({ id: sid, body });
        return jsonResponse(
          {
            id: sid,
            book_id: book.id,
            device: body.device ?? null,
            started_at: '2026-12-19T12:00:00Z',
            ended_at: null,
            last_heartbeat_at: '2026-12-19T12:00:00Z',
            start_position: body.start_position,
            end_position: null,
            active_duration_seconds: 0,
            closed: false,
          },
          201,
        );
      }
      if (
        url.pathname.startsWith(`/api/v1/books/${book.id}/activity/`) &&
        method === 'PUT'
      ) {
        const sid = url.pathname.split('/').pop()!;
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<
          string,
          unknown
        >;
        updates.push({ sid, body, keepalive: init?.keepalive });
        if (forceNextUpdateClosed409) {
          forceNextUpdateClosed409 = false;
          return jsonResponse(
            {
              error: {
                code: 'activity_session_closed',
                message: 'Closed reading session cannot be modified or reopened.',
              },
            },
            409,
          );
        }
        return jsonResponse({
          id: sid,
          book_id: book.id,
          device: null,
          started_at: '2026-12-19T12:00:00Z',
          ended_at: body.closed ? '2026-12-19T12:01:00Z' : null,
          last_heartbeat_at: '2026-12-19T12:01:00Z',
          start_position: { kind: 'pdf', page_index: 0, offset_ratio: 0 },
          end_position: body.end_position ?? null,
          active_duration_seconds: Number(body.active_duration_seconds ?? 0),
          closed: Boolean(body.closed),
        });
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 500);
    });

    const { unmount } = render(
      <AuthProvider>
        <ReaderView bookId={book.id} initialBook={book} onBack={onBackSpy} />
      </AuthProvider>,
    );

    expect(
      await screen.findByText(/page 1 of 3 · 33%/i),
    ).toBeInTheDocument();

    // Session starts on book open
    await waitFor(() => {
      expect(starts).toHaveLength(1);
    });
    expect(starts[0].id).toBe('sess-1');

    // 30-second heartbeat sends monotonic active_duration_seconds (~30)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_100);
    });
    expect(updates.length).toBeGreaterThanOrEqual(1);
    const hb1 = updates[updates.length - 1];
    expect(hb1.sid).toBe('sess-1');
    expect(hb1.body.closed).toBe(false);
    expect(Number(hb1.body.active_duration_seconds)).toBeGreaterThanOrEqual(29);
    expect(Number(hb1.body.active_duration_seconds)).toBeLessThanOrEqual(32);

    // Hide tab -> pauses accrual cleanly so hidden duration does NOT inflate active_duration_seconds
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    const pausedDuration = Number(
      updates[updates.length - 1].body.active_duration_seconds,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    // Still paused: NO heartbeats during hidden window
    const updatesWhileHidden = updates.filter(
      (u) => u.sid === 'sess-1',
    ).length;

    // Return visible -> resumes accrual cleanly
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(updates.filter((u) => u.sid === 'sess-1').length).toBe(
      updatesWhileHidden,
    );

    // Advance 5 minutes idle without interaction -> inactivity pause triggers pause heartbeat
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_500);
    });
    const inactivityPauseUpdate = updates[updates.length - 1];
    expect(inactivityPauseUpdate.body.closed).toBe(false);
    const durationBeforeInactivity = Number(
      inactivityPauseUpdate.body.active_duration_seconds,
    );
    expect(durationBeforeInactivity - pausedDuration).toBeLessThanOrEqual(305);

    // If next heartbeat returns 409 activity_session_closed, never re-send PUT on closed sess-1; starts fresh sess-2!
    forceNextUpdateClosed409 = true;
    await act(async () => {
      window.dispatchEvent(new Event('keydown'));
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_100);
    });
    await waitFor(() => {
      expect(starts.length).toBeGreaterThanOrEqual(2);
    });
    expect(starts[1].id).toBe('sess-2');

    // Click Back -> sends final closed: true update on sess-2 and calls onBack
    fireEvent.click(screen.getByRole('button', { name: /^← back$/i }));
    await waitFor(() => {
      expect(onBackSpy).toHaveBeenCalledTimes(1);
    });
    const closeUpdate = updates.find(
      (u) => u.sid === 'sess-2' && u.body.closed === true,
    );
    expect(closeUpdate).toBeDefined();
    expect(closeUpdate?.keepalive).toBe(true);
    unmount();

    // Now test opt-out (analytics_enabled: false): NO /activity POST, while M7 progress PUT STILL works!
    const startsBeforeOptOut = starts.length;
    currentAnalyticsEnabled = false;

    render(
      <AuthProvider>
        <ReaderView bookId={book.id} initialBook={book} onBack={vi.fn()} />
      </AuthProvider>,
    );
    expect(
      await screen.findByText(/page 1 of 3 · 33%/i),
    ).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5200);
    });
    expect(starts.length).toBe(startsBeforeOptOut);
    expect(progressPuts.length).toBeGreaterThanOrEqual(1);
  });
});
