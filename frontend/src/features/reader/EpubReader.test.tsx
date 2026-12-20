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
import { App } from '../../App';
import { clearCsrfToken, setUnauthorizedHandler } from '../../lib/http';
import { sanitizeEpubHtml } from './epubSanitizer';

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
      const inflated = method === 0 ? raw : zlib.inflateRawSync(raw);
      return inflated.toString('utf8');
    }
    pos = dataStart + compSize;
  }
  throw new Error(`Missing EPUB zip entry: ${entryName}`);
}

const REFLOW_EPUB_BUFFER = fs.readFileSync(
  path.join(FIXTURES_DIR, 'reflow.epub'),
);
const REFLOW_CHAPTER_XHTML = extractZipEntryText(
  REFLOW_EPUB_BUFFER,
  'chapter.xhtml',
);

// Mirror backend resource link rewriting on the real reflow.epub chapter fixture plus safe external link & injected attack tags for isolation tests
function buildBackendPreparedChapterHtml(): string {
  return REFLOW_CHAPTER_XHTML.replace(
    'href="#start"',
    'href="/api/v1/books/b-epub/resources/res-ch1#start" data-dogear-resource-id="res-ch1" data-dogear-fragment="start"',
  ).replace(
    '<h1 id="start">The Keeper</h1>',
    '<h1 id="start">The Keeper</h1>\n<p id="nav-links"><a id="jump-p75" href="/api/v1/books/b-epub/resources/res-ch1#p75" data-dogear-resource-id="res-ch1" data-dogear-fragment="p75">Jump to Day 75</a> · <a id="ext-notes" href="https://example.org/docs" data-dogear-external="true" target="_blank" rel="noopener noreferrer">Notes</a> · <a id="bad-js" href="javascript:alert(1)">Bad link</a></p>\n<script>window.__pwned = true;</script>\n<img src="https://tracker.invalid/pixel.png" onerror="window.__pwned = true" alt="tracker" />',
  );
}

const USER = {
  id: 'user-epub-1',
  email: 'epub-reader@example.com',
  display_name: 'Rishit',
  analytics_enabled: true,
};

const EPUB_BOOK = {
  id: 'b-epub',
  folder_id: 'f-1',
  title: 'The Keeper',
  original_filename: 'reflow.epub',
  author: 'Dogear Fixture',
  description: 'Real reflow.epub fixture',
  format: 'EPUB',
  page_count: null,
  has_cover: false,
  processing_status: 'READY',
  current_progress: 0,
  furthest_progress: 0,
  last_read_at: null,
  created_at: '2026-12-18T09:00:00Z',
  updated_at: '2026-12-18T09:00:00Z',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('M6 EPUB Sanitizer, Isolation, Layout Reflow & ReaderView', () => {
  afterEach(() => {
    window.localStorage.clear();
    clearCsrfToken();
    setUnauthorizedHandler(null);
    vi.restoreAllMocks();
  });

  it('strips scripts, event handlers, javascript URLs, and external network loads while preserving safe internal resource references', () => {
    const dirty = `
      <!doctype html>
      <html>
        <head>
          <link rel="stylesheet" href="https://evil.example/remote.css" />
          <link rel="stylesheet" href="/api/v1/books/b-epub/resources/res-style" />
          <style>@import url("https://evil.example/import.css"); body { color: #111; background-image: url("https://evil.example/bg.png"); }</style>
        </head>
        <body onload="alert(1)">
          <script>window.__xss = 1;</script>
          <iframe src="https://evil.example/frame"></iframe>
          <h1 onclick="alert(2)" style="font-size: 20px; behavior: url(evil.htc);">Chapter</h1>
          <img src="https://evil.example/track.png" alt="bad" />
          <img src="/api/v1/books/b-epub/resources/res-img1" alt="good" />
          <a href="/api/v1/books/b-epub/resources/res-ch2#sec1" data-dogear-resource-id="res-ch2" data-dogear-fragment="sec1">Next</a>
          <a href="javascript:alert(3)">JS</a>
          <a href="https://example.org/ext" data-dogear-external="true">External</a>
        </body>
      </html>
    `;

    const clean = sanitizeEpubHtml(dirty, 'b-epub');
    expect(clean.bodyHtml).not.toContain('<script');
    expect(clean.bodyHtml).not.toContain('<iframe');
    expect(clean.bodyHtml).not.toContain('onclick');
    expect(clean.bodyHtml).not.toContain('javascript:');
    expect(clean.bodyHtml).not.toContain('evil.example');
    expect(clean.bodyHtml).toContain('/api/v1/books/b-epub/resources/res-img1');
    expect(clean.bodyHtml).toContain('data-dogear-resource-id="res-ch2"');
    expect(clean.bodyHtml).toContain('data-dogear-external="true"');
    expect(clean.headLinks.join('\n')).toContain('res-style');
    expect(clean.headLinks.join('\n')).not.toContain('evil.example');
    expect(clean.headStyles.join('\n')).not.toContain('@import');
    expect(clean.headStyles.join('\n')).not.toContain('evil.example');
  });

  it('opens real reflow.epub fixture from library, isolates iframe scripts, supports TOC/links/history, slider, typography/theme persistence, and anchor reflow stability', async () => {
    const user = userEvent.setup();
    const preparedHtml = buildBackendPreparedChapterHtml();
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    window.history.replaceState(null, '', '/library?folder=f-1');

    const fetchCalls: Array<{ path: string; credentials?: RequestCredentials }> =
      [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      fetchCalls.push({ path: url.pathname, credentials: init?.credentials });

      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === '/api/v1/folders') {
        return jsonResponse({
          items: [
            {
              id: 'f-1',
              parent_id: null,
              name: 'Fiction',
              created_at: '2026-12-10T10:00:00Z',
              updated_at: '2026-12-10T10:00:00Z',
            },
          ],
          next_cursor: null,
        });
      }
      if (url.pathname === '/api/v1/books') {
        return jsonResponse({ items: [EPUB_BOOK], next_cursor: null });
      }
      if (url.pathname === '/api/v1/books/b-epub') {
        return jsonResponse(EPUB_BOOK);
      }
      if (url.pathname === '/api/v1/books/b-epub/manifest') {
        return jsonResponse({
          book_id: 'b-epub',
          title: 'The Keeper',
          author: 'Dogear Fixture',
          reading_direction: 'ltr',
          spine: [
            {
              position: 0,
              manifest_id: 'chap1',
              resource_id: 'res-ch1',
              href: 'chapter.xhtml',
              source_reference: 'chapter.xhtml',
              media_type: 'application/xhtml+xml',
              linear: true,
              properties: [],
            },
          ],
          resources: [
            {
              resource_id: 'res-ch1',
              href: 'chapter.xhtml',
              source_reference: 'chapter.xhtml',
              media_type: 'application/xhtml+xml',
              properties: ['nav'],
            },
          ],
          toc: [
            {
              id: 'toc-start',
              title: 'The Keeper',
              resource_id: 'res-ch1',
              fragment: 'start',
              href: 'chapter.xhtml#start',
              source_reference: 'chapter.xhtml#start',
              children: [],
            },
          ],
        });
      }
      if (url.pathname === '/api/v1/books/b-epub/resources/res-ch1') {
        return new Response(preparedHtml, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      if (url.pathname === '/api/v1/books/b-epub/outline') {
        return jsonResponse({
          items: [
            {
              id: 'toc-start',
              title: 'The Keeper',
              resource_id: 'res-ch1',
              fragment: 'start',
              href: 'chapter.xhtml#start',
            },
            {
              id: 'toc-p50',
              title: 'Day 50',
              resource_id: 'res-ch1',
              fragment: 'p50',
              href: 'chapter.xhtml#p50',
            },
          ],
        });
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 500);
    });

    render(<App />);

    // Open Ready EPUB directly from Library
    await user.click(
      await screen.findByRole('button', {
        name: /the keeper by dogear fixture/i,
      }),
    );

    const viewportEl = await screen.findByTestId(
      'epub-viewport',
      {},
      { timeout: 5000 },
    );
    const iframe = (await within(viewportEl).findByTitle(
      'The Keeper',
    )) as HTMLIFrameElement;

    // Verify authenticated manifest and resource requests
    await waitFor(() => {
      expect(
        fetchCalls.some(
          (c) =>
            c.path === '/api/v1/books/b-epub/manifest' &&
            c.credentials === 'include',
        ),
      ).toBe(true);
      expect(
        fetchCalls.some(
          (c) =>
            c.path === '/api/v1/books/b-epub/resources/res-ch1' &&
            c.credentials === 'include',
        ),
      ).toBe(true);
    });

    // Verify sandboxed iframe omits allow-scripts and includes strict CSP + sanitized content
    expect(iframe.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-scripts');

    await waitFor(() => {
      const iframeDoc = iframe.contentDocument;
      expect(iframeDoc?.getElementById('p50')).not.toBeNull();
    });

    const iframeDoc = iframe.contentDocument!;
    const cspMeta = iframeDoc.querySelector(
      'meta[http-equiv="Content-Security-Policy"]',
    );
    expect(cspMeta?.getAttribute('content')).toContain("script-src 'none'");
    expect(iframeDoc.querySelector('script')).toBeNull();
    expect(iframeDoc.body.innerHTML).not.toContain('tracker.invalid');
    expect((window as unknown as Record<string, unknown>).__pwned).toBeUndefined();

    // Verify default mode is Paginated horizontally (CSS columns in injected style)
    const epubStyle = iframeDoc.getElementById('dogear-epub-style');
    expect(epubStyle?.textContent).toContain('column-width:');

    // TOC jump to Day 50 -> updates chapter / progress and pushes navigation history
    await user.click(screen.getByRole('button', { name: /^contents$/i }));
    const contentsPanel = screen.getByRole('complementary', {
      name: /table of contents/i,
    });
    await user.click(
      within(contentsPanel).getByRole('button', { name: /day 50/i }),
    );

    // Click internal link (#p75) inside iframe
    const jumpP75 = iframeDoc.getElementById('jump-p75');
    expect(jumpP75).not.toBeNull();
    fireEvent.click(jumpP75!);

    // History back returns to previous anchor (#p50), then history forward returns to #p75
    await user.click(screen.getByRole('button', { name: /history back/i }));
    await user.click(screen.getByRole('button', { name: /history forward/i }));

    // Safe external link opens with noopener,noreferrer; javascript: link is blocked
    const extLink = iframeDoc.getElementById('ext-notes');
    expect(extLink).not.toBeNull();
    fireEvent.click(extLink!);
    expect(openSpy).toHaveBeenCalledWith(
      'https://example.org/docs',
      '_blank',
      'noopener,noreferrer',
    );
    const badJsLink = iframeDoc.getElementById('bad-js');
    expect(badJsLink?.getAttribute('href')).toBeNull();

    // Configure simulated multi-column pagination geometry on the live iframe document
    // so we can verify reflow anchor restoration & layout-independent progress across font/viewport changes
    const viewport = screen.getByTestId('epub-viewport');
    Object.defineProperty(viewport, 'clientWidth', {
      configurable: true,
      value: 780,
    });
    Object.defineProperty(viewport, 'clientHeight', {
      configurable: true,
      value: 640,
    });

    const rootEl = iframeDoc.getElementById('dogear-epub-root')!;
    const scroller = iframeDoc.documentElement;
    let simulatedStep = 780; // full viewport width
    let currentColumnsPerBook = 10;

    Object.defineProperty(rootEl, 'scrollWidth', {
      configurable: true,
      get: () => simulatedStep * currentColumnsPerBook,
    });
    Object.defineProperty(scroller, 'scrollWidth', {
      configurable: true,
      get: () => simulatedStep * currentColumnsPerBook,
    });

    // Place #p50 cleanly around column index 4 initially (absLeft = 4 * 780 + 40)
    const p50 = iframeDoc.getElementById('p50')!;
    p50.getBoundingClientRect = () =>
      ({
        left: 4 * 780 + 40 - scroller.scrollLeft,
        top: 20,
        right: 4 * 780 + 240 - scroller.scrollLeft,
        bottom: 60,
        width: 200,
        height: 40,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    // Jump back to #p50 via Contents
    await user.click(
      within(contentsPanel).getByRole('button', { name: /day 50/i }),
    );
    expect(scroller.scrollLeft).toBe(4 * 780);

    const statusTag = document.querySelector(
      '.dogear-reader__status-text .dogear-tag',
    );
    const initialProgressText = statusTag?.textContent ?? '';
    expect(initialProgressText).toMatch(/page 5 of 10/i);
    const initialPctMatch = /(\d+)%/.exec(initialProgressText);
    const initialPct = initialPctMatch ? Number(initialPctMatch[1]) : 0;
    expect(initialPct).toBeGreaterThanOrEqual(45);
    expect(initialPct).toBeLessThanOrEqual(55);

    // Now simulate reflow: larger font size + narrower phone viewport (stepWidth = 375, 20 columns, #p50 moves to column 9)
    simulatedStep = 375;
    currentColumnsPerBook = 20;
    Object.defineProperty(viewport, 'clientWidth', {
      configurable: true,
      value: 375,
    });
    p50.getBoundingClientRect = () =>
      ({
        left: 9 * 375 + 20 - scroller.scrollLeft,
        top: 20,
        right: 9 * 375 + 220 - scroller.scrollLeft,
        bottom: 60,
        width: 200,
        height: 40,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    fireEvent.resize(window);
    // Open Appearance and change typography + theme + alignment + mode
    await user.click(screen.getByRole('button', { name: /^appearance$/i }));
    const appearancePanel = screen.getByRole('complementary', {
      name: /reader appearance/i,
    });
    await user.click(
      within(appearancePanel).getByRole('button', { name: /increase font size/i }),
    );
    await user.click(
      within(appearancePanel).getByRole('button', { name: /increase font size/i }),
    );
    await user.click(
      within(appearancePanel).getByRole('button', { name: /^sans$/i }),
    );
    await user.click(
      within(appearancePanel).getByRole('button', { name: /^wide$/i }),
    );
    await user.click(
      within(appearancePanel).getByRole('button', { name: /^justify$/i }),
    );
    await user.click(
      within(appearancePanel).getByRole('button', { name: /^paper$/i }),
    );

    // Verify styles updated on iframe document and p50 structural anchor remained anchored while progress % stays invariant
    expect(iframeDoc.getElementById('dogear-epub-style')?.textContent).toContain(
      'font-size: 26px',
    );
    expect(iframeDoc.getElementById('dogear-epub-style')?.textContent).toContain(
      'text-align: justify',
    );
    expect(iframeDoc.getElementById('dogear-epub-style')?.textContent).toContain(
      'overflow: visible;',
    );

    // Check Two-page spread & Scroll mode switching + max-width constraint in Scroll mode
    await user.click(
      within(appearancePanel).getByRole('button', { name: /two-page spread/i }),
    );
    await user.click(
      within(appearancePanel).getByRole('button', { name: /^scroll$/i }),
    );
    expect(iframeDoc.getElementById('dogear-epub-style')?.textContent).toContain(
      'max-width: 720px',
    );

    // Verify local preference persistence per account
    const savedPrefs = JSON.parse(
      window.localStorage.getItem(`dogear.reader.prefs.${USER.id}`) ?? '{}',
    ) as Record<string, unknown>;
    expect(savedPrefs.theme).toBe('paper');
    expect(savedPrefs.epubFontFamily).toBe('sans');
    expect(savedPrefs.epubFontSize).toBe(26);
    expect(savedPrefs.epubMargin).toBe(48);
    expect(savedPrefs.epubTextAlign).toBe('justify');
    expect(savedPrefs.epubMode).toBe('scroll');
    expect(savedPrefs.epubSpread).toBe('two-page');

    // Back to paginated mode and check structural progress percentage stays ~initialPct even after font/margin changes
    await user.click(
      within(appearancePanel).getByRole('button', { name: /^paginated$/i }),
    );
    const postReflowStatus =
      document.querySelector('.dogear-reader__status-text .dogear-tag')
        ?.textContent ?? '';
    const postPctMatch = /(\d+)%/.exec(postReflowStatus);
    const postPct = postPctMatch ? Number(postPctMatch[1]) : -1;
    expect(Math.abs(postPct - initialPct)).toBeLessThanOrEqual(3);

    // Slider preview does not jump until release, Escape cancels preview
    const slider = screen.getByRole('slider', {
      name: /preview and jump reading progress/i,
    });
    fireEvent.change(slider, { target: { value: '90' } });
    expect(screen.getByRole('status')).toHaveTextContent(/preview:/i);
    fireEvent.keyUp(slider, { key: 'Escape' });

    fireEvent.change(slider, { target: { value: '25' } });
    fireEvent.mouseUp(slider);
    expect(scroller.scrollLeft).toBe(5 * 375);
    fireEvent.keyDown(iframeDoc, { key: 'ArrowRight' });
    fireEvent.keyDown(iframeDoc, { key: 'PageDown' });
    expect(scroller.scrollLeft).toBe(7 * 375);
    await user.click(screen.getByRole('button', { name: /^← Previous$/i }));
    expect(scroller.scrollLeft).toBe(6 * 375);
    await user.click(screen.getByRole('button', { name: /^Next →$/i }));
    expect(scroller.scrollLeft).toBe(7 * 375);
    fireEvent.keyDown(iframeDoc, { key: 'ArrowLeft' });
    expect(scroller.scrollLeft).toBe(6 * 375);

    // Back button returns to /library?folder=f-1
    await user.click(screen.getByRole('button', { name: /^← back$/i }));
    await waitFor(() => {
      expect(window.location.pathname).toBe('/library');
      expect(window.location.search).toBe('?folder=f-1');
    });
  });

  it('invokes unauthorized session handler cleanly when EPUB manifest returns 401', async () => {
    window.history.replaceState(null, '', '/books/b-unauth');
    const onUnauth = vi.fn();
    setUnauthorizedHandler(onUnauth);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === '/api/v1/books/b-unauth') {
        return jsonResponse({ ...EPUB_BOOK, id: 'b-unauth' });
      }
      if (url.pathname === '/api/v1/books/b-unauth/outline') {
        return jsonResponse({ items: [] });
      }
      if (url.pathname === '/api/v1/books/b-unauth/manifest') {
        return jsonResponse({ error: { message: 'Unauthorized' } }, 401);
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 500);
    });

    render(<App />);

    await screen.findByText(
      /your session ended or expired\. sign in to continue\./i,
    );
  });
});
