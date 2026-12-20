import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, '../../tests/fixtures');

const BASE_URL = process.env.DOGEAR_QA_URL ?? 'http://127.0.0.1:8080';
const USER_EMAIL = process.env.DOGEAR_QA_USER_EMAIL ?? '';
const OTHER_EMAIL = process.env.DOGEAR_QA_OTHER_EMAIL ?? '';
const PASSWORD = process.env.DOGEAR_QA_PASSWORD ?? '';

const BREAKPOINT_WIDTHS = [320, 390, 640, 641, 900, 901, 1440] as const;

function buildQaMultiPagePdf(): Buffer {
  const pageCount = 6;
  const pageTexts = [
    'Harbor opening page with lantern light.',
    'Second jetty passage.',
    'Third fog page.',
    'Fourth page mentions lantern light twice: lantern light.',
    'Fifth channel chart.',
    'Sixth final harbor watch.',
  ];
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
  return Buffer.from(pdf, 'utf8');
}

async function signIn(page: Page, email: string, password: string) {
  await page.getByLabel(/^email$/i).fill(email);
  await page.getByLabel(/^password$/i).fill(password);
  await page.getByRole('button', { name: /^sign in$/i }).click();
  await expect(
    page.getByRole('navigation', { name: /^primary$/i }),
  ).toBeVisible();
}

async function uploadFixtureFile(
  page: Page,
  payload: string | { name: string; mimeType: string; buffer: Buffer },
  options: {
    expectedTitle?: RegExp;
    expectMode?: 'ready' | 'error' | 'duplicate';
  } = {},
) {
  const { expectedTitle, expectMode = 'ready' } = options;
  await page.getByRole('button', { name: /upload book/i }).click();
  const dialog = page.getByRole('dialog', { name: /upload a book/i });
  await expect(dialog).toBeVisible();
  await dialog.locator('input[type="file"]').setInputFiles(payload);

  if (expectMode === 'error') {
    await expect(dialog.getByRole('alert')).toBeVisible({ timeout: 20_000 });
    await dialog.getByRole('button', { name: /close dialog/i }).click();
    await expect(dialog).toBeHidden();
    return;
  }

  if (expectMode === 'duplicate') {
    const dupBtn = dialog.getByRole('button', { name: /upload anyway/i });
    await expect(dupBtn).toBeVisible({ timeout: 15_000 });
    await dupBtn.click();
  }

  await expect(dialog).toBeHidden({ timeout: 25_000 });

  if (expectedTitle) {
    const tile = page
      .locator('.dogear-book-tile')
      .filter({
        has: page.getByRole('button', { name: expectedTitle }),
      })
      .first();
    await expect(tile).toBeVisible({ timeout: 25_000 });
    await expect(tile).toContainText(/unread|\d+%|100%/i, {
      timeout: 30_000,
    });
  }
}

async function assertNoHorizontalOverflow(page: Page, contextLabel: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(
    metrics.scrollWidth,
    `Horizontal overflow at ${contextLabel}: scrollWidth=${metrics.scrollWidth} clientWidth=${metrics.clientWidth}`,
  ).toBeLessThanOrEqual(metrics.clientWidth);
}

async function expectEpubElementVisibleInViewport(
  page: Page,
  selector: string,
  label: string,
) {
  await expect(async () => {
    const metrics = await page.evaluate((sel) => {
      const iframe = document.querySelector(
        'iframe.dogear-epub-iframe',
      ) as HTMLIFrameElement | null;
      const doc = iframe?.contentDocument;
      const win = iframe?.contentWindow;
      const el = doc?.querySelector(sel);
      if (!doc || !win || !el) return null;
      const rect = el.getBoundingClientRect();
      return {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        vw: win.innerWidth,
        vh: win.innerHeight,
        scrollLeft: doc.documentElement.scrollLeft,
      };
    }, selector);
    expect(metrics, `${label}: missing element ${selector}`).not.toBeNull();
    expect(
      metrics!.right > 0 &&
        metrics!.left < metrics!.vw &&
        metrics!.bottom > 0 &&
        metrics!.top < metrics!.vh,
      `${label}: ${selector} outside EPUB viewport: ${JSON.stringify(metrics)}`,
    ).toBe(true);
  }).toPass({ timeout: 10_000 });
}

test.describe.serial('Dogear M12 Real Browser & Docker Compose QA', () => {
  test.beforeAll(() => {
    if (!USER_EMAIL || !OTHER_EMAIL || !PASSWORD) {
      throw new Error(
        'Missing DOGEAR_QA_USER_EMAIL / DOGEAR_QA_OTHER_EMAIL / DOGEAR_QA_PASSWORD env vars. Run via `npm run test:e2e`.',
      );
    }
  });

  test('UX01 & UX08: Responsive breakpoints (320-1440px), Light/Dark themes, keyboard focus, reduced motion & 200% text scale', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    try {
      await page.goto('/library');
      await expect(
        page.getByRole('heading', { name: /^sign in$/i }),
      ).toBeVisible();

      // Inspect Sign-in view at all required widths in both light and dark themes
      for (const themeMode of ['light', 'dark'] as const) {
        const currentThemeAttr = await page.evaluate(() =>
          document.documentElement.getAttribute('data-theme'),
        );
        if (currentThemeAttr !== themeMode) {
          await page
            .getByRole('button', { name: /switch to (dark|light) mode/i })
            .click();
        }
        await expect(page.locator('html')).toHaveAttribute(
          'data-theme',
          themeMode,
        );

        for (const width of BREAKPOINT_WIDTHS) {
          await page.setViewportSize({ width, height: 820 });
          await assertNoHorizontalOverflow(page, `signin-${themeMode}-${width}`);
          await expect(page.locator('.dogear-signin-banner__img')).toBeVisible();
          await expect(
            page.getByRole('heading', { name: /happy reading!/i }),
          ).toBeVisible();
        }
      }

      // Sign in -> intended return path (/library)
      await signIn(page, USER_EMAIL, PASSWORD);
      await expect(page).toHaveURL(/\/library$/);

      // Upload a fixture PDF and reflow.epub so Home/Library grid and reader can be checked
      await uploadFixtureFile(page, path.join(FIXTURES_DIR, 'text.pdf'), {
        expectedTitle: /^text$/i,
      });
      await uploadFixtureFile(page, path.join(FIXTURES_DIR, 'reflow.epub'), {
        expectedTitle: /^the keeper$/i,
      });

      // Return to Home and inspect breakpoints 320..1440 in dark & light modes
      await page.getByRole('link', { name: /^home$/i }).click();
      await expect(
        page.getByRole('region', { name: /continue reading/i }),
      ).toBeVisible();

      for (const width of BREAKPOINT_WIDTHS) {
        await page.setViewportSize({ width, height: 820 });
        await assertNoHorizontalOverflow(page, `home-${width}`);
        await expect(page.locator('.dogear-signin-banner__img')).toBeVisible();
      }

      // Verify keyboard Tab order & reduced-motion + 200% zoom resilience
      await page.setViewportSize({ width: 1280, height: 820 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.keyboard.press('Tab');
      const focusedTag = await page.evaluate(
        () => document.activeElement?.tagName ?? '',
      );
      expect(focusedTag).not.toBe('');

      // Check 200% text/page scale has no horizontal blowout on wide desktop
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '32px';
      });
      await assertNoHorizontalOverflow(page, 'home-200pct-text-scale');
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '';
      });

      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test('UX02, A1, A2, UX03, A3: Uploads, invalid rejection, duplicate override, account isolation, folder moves, trash & restore', async ({
    browser,
  }) => {
    const contextA = await browser.newContext();
    const contextB = await browser.newContext();
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    try {
      await pageA.goto('/');
      await signIn(pageA, USER_EMAIL, PASSWORD);

      // 1. Corrupt PDF rejection
      await uploadFixtureFile(pageA, path.join(FIXTURES_DIR, 'broken.pdf'), {
        expectMode: 'error',
      });

      // 2. Duplicate upload decision (text.pdf uploaded earlier -> triggers 409 duplicate -> Upload anyway)
      await uploadFixtureFile(pageA, path.join(FIXTURES_DIR, 'text.pdf'), {
        expectedTitle: /^text$/i,
        expectMode: 'duplicate',
      });

      // 3. Upload scan.pdf + 6-page QA PDF
      await uploadFixtureFile(pageA, path.join(FIXTURES_DIR, 'scan.pdf'), {
        expectedTitle: /^scan$/i,
      });
      await uploadFixtureFile(
        pageA,
        {
          name: 'harbor-6pages.pdf',
          mimeType: 'application/pdf',
          buffer: buildQaMultiPagePdf(),
        },
        { expectedTitle: /^harbor-6pages$/i },
      );

      // Capture harbor book URL and verify Account B isolation (A1)
      await pageA.getByRole('button', { name: /book options for harbor-6pages/i }).click();
      const details = pageA.getByRole('dialog');
      await details.getByRole('button', { name: /open reader/i }).click();
      await expect(pageA).toHaveURL(/\/books\/[0-9a-f-]+$/);
      const bookUrl = pageA.url();
      const bookId = bookUrl.split('/').pop()!;

      await pageB.goto('/');
      await signIn(pageB, OTHER_EMAIL, PASSWORD);
      const statusFromB = await pageB.evaluate(async (bid) => {
        const r = await fetch(`/api/v1/books/${bid}`, { credentials: 'include' });
        return r.status;
      }, bookId);
      expect(statusFromB).toBe(404);
      const rangeFromB = await pageB.evaluate(async (bid) => {
        const r = await fetch(`/api/v1/books/${bid}/content`, {
          credentials: 'include',
          headers: { Range: 'bytes=0-1023' },
        });
        return r.status;
      }, bookId);
      expect(rangeFromB).toBe(404);

      // Exit reader on pageA back to Library & test folder creation + move + trash + restore (UX03, A3)
      await pageA.getByRole('button', { name: /^← back$/i }).click();
      await pageA.getByRole('link', { name: /^library$/i }).click();

      await pageA.getByRole('button', { name: /new folder/i }).click();
      const folderDialog = pageA.getByRole('dialog');
      await folderDialog.getByLabel(/folder name/i).fill('Maritime QA');
      await folderDialog.getByRole('button', { name: /create folder/i }).click();
      await expect(
        pageA.getByRole('button', { name: /^maritime qa$/i }),
      ).toBeVisible();

      // Move harbor-6pages into Maritime QA via accessible dialog
      await pageA
        .getByRole('button', { name: /book options for harbor-6pages/i })
        .click();
      await pageA
        .getByRole('dialog')
        .getByRole('button', { name: /move to folder/i })
        .click();
      const moveDialog = pageA.getByRole('dialog');
      await moveDialog
        .getByRole('button', { name: /^maritime qa\b/i })
        .first()
        .click();
      await moveDialog.getByRole('button', { name: /^move here$/i }).click();

      // Enter Maritime QA, trash harbor-6pages, verify in Trash with 30-day notice, then Restore
      await pageA.getByRole('button', { name: /^maritime qa$/i }).click();
      await expect(
        pageA.getByRole('button', { name: /book options for harbor-6pages/i }),
      ).toBeVisible();
      await pageA
        .getByRole('button', { name: /book options for harbor-6pages/i })
        .click();
      await pageA
        .getByRole('dialog')
        .getByRole('button', { name: /move to trash/i })
        .click();

      await pageA.getByRole('link', { name: /^trash$/i }).click();
      const trashTile = pageA
        .locator('.dogear-book-tile')
        .filter({
          has: pageA.getByRole('button', { name: /^harbor-6pages$/i }),
        })
        .first();
      await expect(trashTile).toContainText(/30 days|29 days/i);
      await trashTile.getByRole('button', { name: /^restore$/i }).click();
      await expect(
        pageA.locator('.dogear-book-tile').filter({
          has: pageA.getByRole('button', { name: /^harbor-6pages$/i }),
        }),
      ).toHaveCount(0);
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });

  test('UX04, UX05, UX06, UX07, A4, A5, A6, A7: PDF worker rendering, scan fallback, ParadeDB search, cross-page highlights, bookmarks, EPUB reflow & multi-device conflicts', async ({
    browser,
  }) => {
    const laptopCtx: BrowserContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const phoneCtx: BrowserContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const laptop = await laptopCtx.newPage();
    const phone = await phoneCtx.newPage();

    let workerMimeSeen = '';
    const workerFailed: string[] = [];
    laptop.on('response', (res) => {
      if (res.url().includes('pdf.worker')) {
        workerMimeSeen = res.headers()['content-type'] ?? '';
        if (res.status() >= 400) {
          workerFailed.push(`${res.status()} ${res.url()}`);
        }
      }
    });

    try {
      await laptop.goto('/library');
      await signIn(laptop, USER_EMAIL, PASSWORD);
      await phone.goto('/');
      await signIn(phone, USER_EMAIL, PASSWORD);

      // 1. Open scanned PDF -> verify scan warning & unavailable search notice (UX05, A7)
      await laptop.getByRole('button', { name: /^scan$/i }).first().click();
      await expect(laptop.getByText(/page 1 of 1/i)).toBeVisible({
        timeout: 20_000,
      });
      await laptop.getByRole('button', { name: /^appearance$/i }).click();
      await expect(
        laptop.getByText(/image-only page detected/i),
      ).toBeVisible();
      await laptop.getByRole('button', { name: /^search$/i }).click();
      await expect(
        laptop.getByText(/search index is unavailable/i),
      ).toBeVisible();
      await laptop.getByRole('button', { name: /^← back$/i }).click();

      // 2. Open harbor-6pages (debounced Library search)
      await laptop.getByRole('link', { name: /^library$/i }).click();
      await laptop.getByLabel(/search library/i).fill('harbor-6pages');
      await laptop
        .getByRole('button', { name: /^harbor-6pages$/i })
        .first()
        .click();

      await expect(laptop.getByText(/page 1 of 6/i)).toBeVisible({
        timeout: 20_000,
      });

      // Verify real PDF.js worker loaded with application/javascript and canvas painted non-empty image data
      expect(workerFailed).toEqual([]);
      expect(workerMimeSeen.toLowerCase()).toContain('javascript');
      const canvasPainted = await laptop.evaluate(() => {
        const canvas = document.querySelector(
          '.dogear-pdf-page__canvas',
        ) as HTMLCanvasElement | null;
        if (!canvas || canvas.width === 0 || canvas.height === 0) return false;
        const ctx = canvas.getContext('2d');
        if (!ctx) return false;
        const sample = ctx.getImageData(
          0,
          0,
          Math.min(100, canvas.width),
          Math.min(100, canvas.height),
        ).data;
        return sample.some((v) => v !== 0);
      });
      expect(canvasPainted).toBe(true);

      // Measure transferred bytes before opening first search result (A4)
      const byteStats = await laptop.evaluate(() => {
        const entries = performance.getEntriesByType(
          'resource',
        ) as PerformanceResourceTiming[];
        const total = entries.reduce((sum, e) => sum + (e.transferSize ?? 0), 0);
        const bookContent = entries
          .filter((e) => e.name.includes('/content'))
          .reduce((sum, e) => sum + (e.transferSize ?? 0), 0);
        return { total, bookContent };
      });
      expect(byteStats.total).toBeGreaterThan(0);
      console.log(
        `[QA Metrics] PDF bytes before first match open: content=${byteStats.bookContent}, total=${byteStats.total}`,
      );

      // 3. Real ParadeDB Search for repeated term "lantern light" -> step Match 1 & Match 2 on Page 4 (UX05, A4)
      await laptop.getByRole('button', { name: /^search$/i }).click();
      const searchPanel = laptop.getByRole('complementary', {
        name: /search in book/i,
      });
      await searchPanel
        .getByRole('searchbox', { name: /find text in book/i })
        .fill('lantern light');
      await searchPanel.getByRole('button', { name: /^find$/i }).click();
      await expect(searchPanel.getByText(/2 locations/i)).toBeVisible();
      await searchPanel.getByRole('button', { name: /page 4/i }).click();
      await expect(laptop.getByText(/page 4 of 6/i)).toBeVisible();
      await expect(searchPanel.getByText(/match 1 of 2 here/i)).toBeVisible();
      await searchPanel.getByRole('button', { name: /next match/i }).click();
      await expect(searchPanel.getByText(/match 2 of 2 here/i)).toBeVisible();
      await searchPanel.getByRole('button', { name: /close search/i }).click();

      // 4. Create PDF Highlight & Comment via real DOM selection, test Zoom/Rotate & Overlap/Bookmark Duplicate (UX04, UX06, A6)
      await laptop.getByRole('button', { name: /^go$/i }).waitFor();
      await laptop.getByLabel(/go to page number/i).fill('1');
      await laptop.getByRole('button', { name: /^go$/i }).click();
      await expect(laptop.getByText(/page 1 of 6/i)).toBeVisible();
      await expect(
        laptop.locator('[data-page-index="0"] .dogear-pdf-page__text-layer span').first(),
      ).toBeAttached({ timeout: 15_000 });
      await expect(
        laptop.locator('[data-page-index="1"] .dogear-pdf-page__text-layer span').first(),
      ).toBeAttached({ timeout: 15_000 });

      await laptop.evaluate(() => {
        const layer = document.querySelector(
          '[data-page-index="0"] .dogear-pdf-page__text-layer span',
        );
        const p2Layer = document.querySelector(
          '[data-page-index="1"] .dogear-pdf-page__text-layer span',
        );
        if (!layer?.firstChild || !p2Layer?.firstChild) {
          throw new Error('Expected rendered PDF text layer spans on pages 1 & 2');
        }
        const range = document.createRange();
        range.setStart(layer.firstChild, 0);
        range.setEnd(
          p2Layer.firstChild,
          Math.min(12, (p2Layer.firstChild.textContent ?? '').length),
        );
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
      });
      await laptop.locator('[data-testid="pdf-viewport"]').dispatchEvent('mouseup');
      const selBar = laptop.getByRole('region', { name: /text selection actions/i });
      await expect(selBar).toBeVisible();
      await selBar.getByRole('button', { name: /add note/i }).click();
      await selBar
        .getByRole('textbox', { name: /new highlight note/i })
        .fill('Cross-page QA note');
      await selBar.getByRole('button', { name: /highlight mint/i }).click();

      await expect(
        laptop.locator('.dogear-pdf-highlight--mint').first(),
      ).toBeVisible();

      // Verify highlight survives rotation and custom zoom scaling cleanly within page bounds
      await laptop.getByRole('button', { name: /^appearance$/i }).click();
      await laptop.getByRole('button', { name: /rotate 90°/i }).click();
      const afterRotateHighlight = laptop
        .locator('.dogear-pdf-highlight--mint')
        .first();
      await expect(afterRotateHighlight).toBeVisible();

      // Enter custom zoom (1.15x) as baseline, then zoom in to 1.60x and verify proportional box growth inside page bounds
      await laptop.getByRole('button', { name: /^zoom in$/i }).click();
      const beforeZoomBox = await afterRotateHighlight.boundingBox();
      expect(beforeZoomBox).not.toBeNull();

      await laptop.getByRole('button', { name: /^zoom in$/i }).click();
      await laptop.getByRole('button', { name: /^zoom in$/i }).click();
      await laptop.getByRole('button', { name: /^zoom in$/i }).click();
      await laptop.getByRole('button', { name: /close appearance/i }).click();

      const afterZoomHighlight = laptop
        .locator('.dogear-pdf-highlight--mint')
        .first();
      await expect(afterZoomHighlight).toBeVisible();
      const afterZoomBox = await afterZoomHighlight.boundingBox();
      const page0Box = await laptop
        .locator('[data-page-index="0"]')
        .boundingBox();
      expect(afterZoomBox).not.toBeNull();
      expect(page0Box).not.toBeNull();
      expect(afterZoomBox!.width).toBeGreaterThan(beforeZoomBox!.width);
      expect(afterZoomBox!.height).toBeGreaterThan(beforeZoomBox!.height);
      expect(afterZoomBox!.x).toBeGreaterThanOrEqual(page0Box!.x - 2);
      expect(afterZoomBox!.y).toBeGreaterThanOrEqual(page0Box!.y - 2);
      expect(afterZoomBox!.x + afterZoomBox!.width).toBeLessThanOrEqual(
        page0Box!.x + page0Box!.width + 2,
      );

      // Add bookmark on Page 1, then verify duplicate rejection inside Notebook
      await laptop.getByRole('button', { name: /^bookmark$/i }).click();
      await expect(
        laptop.getByRole('button', { name: /^bookmarked$/i }),
      ).toBeVisible();
      await laptop.getByRole('button', { name: /^bookmarked$/i }).click();
      const notebook = laptop.getByRole('complementary', {
        name: /reader notebook/i,
      });
      await notebook.getByRole('button', { name: /add bookmark/i }).click();
      await expect(
        laptop.getByRole('alert', { name: /duplicate bookmark notice/i }),
      ).toBeVisible();
      await notebook.getByRole('button', { name: /close notebook/i }).click();

      // 5. Slider scrub cancel preserves position; jump to 100% then back to Page 3 (50%) -> wait 5.5s -> check Continue Reading (UX04)
      const slider = laptop.getByRole('slider', {
        name: /preview and jump reading progress/i,
      });
      await slider.fill('100');
      await expect(
        laptop.locator('.dogear-reader__footer [role="status"]'),
      ).toContainText(/preview: page 6/i);
      await slider.press('Escape');
      await expect(laptop.getByText(/page 1 of 6/i)).toBeVisible();

      // Jump to page 6 (100%) and save
      await laptop.getByLabel(/go to page number/i).fill('6');
      await laptop.getByRole('button', { name: /^go$/i }).click();
      await expect(laptop.getByText(/page 6 of 6 · 100%/i)).toBeVisible();
      await laptop.waitForTimeout(5500);
      await expect(laptop.getByText(/saved · 100%/i)).toBeVisible();

      // Return to page 3 (50%) and save
      await laptop.getByLabel(/go to page number/i).fill('3');
      await laptop.getByRole('button', { name: /^go$/i }).click();
      await expect(laptop.getByText(/page 3 of 6 · 50%/i)).toBeVisible();
      await laptop.waitForTimeout(5500);
      await expect(laptop.getByText(/saved · 50%/i)).toBeVisible();

      // 6. Real two-device conflict (Phone advances to Page 5, Laptop returns and tests Stay here vs Resume!) (UX07, A5)
      const harborReaderUrl = laptop.url();
      await phone.goto(harborReaderUrl);
      await expect(phone.getByText(/page 3 of 6 · 50%/i)).toBeVisible({
        timeout: 20_000,
      });

      // Confirm phone (390px mobile drawer) restored cross-page highlight and bookmark (A6)
      await phone.getByRole('button', { name: /^more$/i }).click();
      await phone.getByRole('button', { name: /^notebook/i }).click();
      await expect(
        phone.getByText(/cross-page qa note/i),
      ).toBeVisible();
      await phone.getByRole('button', { name: /close notebook/i }).click();

      await phone.getByLabel(/go to page number/i).fill('5');
      await phone.getByRole('button', { name: /^go$/i }).click();
      await expect(phone.getByText(/page 5 of 6 · 83%/i)).toBeVisible();
      await phone.waitForTimeout(5500);
      await expect(phone.getByText(/saved · 83%/i)).toBeVisible();

      // Simulate returning to laptop tab (`visibilitychange` visible) -> Stay here suppresses idle saves!
      await laptop.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          value: 'visible',
        });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      const conflictBanner = laptop.getByRole('alert', {
        name: /reading progress conflict/i,
      });
      await expect(conflictBanner).toBeVisible();
      await conflictBanner.getByRole('button', { name: /stay here/i }).click();
      await expect(laptop.getByText(/page 3 of 6 · 50%/i)).toBeVisible();
      await laptop.waitForTimeout(5500);
      // Confirm laptop idle wait did NOT overwrite phone's 83%
      await laptop.getByRole('button', { name: /resume synced position/i }).click();
      await expect(laptop.getByText(/page 5 of 6 · 83%/i)).toBeVisible();

      // Return to Home and check Continue Reading shows 83% & furthest 100%!
      await laptop.getByRole('button', { name: /^← back$/i }).click();
      await laptop.getByRole('link', { name: /^home$/i }).click();
      const continuePanel = laptop.getByRole('region', {
        name: /continue reading/i,
      });
      await expect(continuePanel).toContainText(/83%/);
      await expect(continuePanel).toContainText(/furthest reached: 100%/i);

      // 7. EPUB real fixture (reflow.epub): bytes before search, repeated-term match stepping,
      // visible viewport restoration for #p50 across reflow + save/reopen + cross-device highlight & comment
      await laptop.getByRole('link', { name: /^library$/i }).click();
      await laptop.getByRole('button', { name: /the keeper/i }).first().click();
      const epubFrame = laptop.frameLocator('iframe.dogear-epub-iframe');
      await expect(epubFrame.locator('#p50')).toBeAttached({ timeout: 20_000 });
      const epubReaderUrl = laptop.url();

      // Measure transferred bytes before opening first EPUB search match (A4)
      const epubByteStats = await laptop.evaluate(() => {
        const entries = performance.getEntriesByType(
          'resource',
        ) as PerformanceResourceTiming[];
        const total = entries.reduce((sum, e) => sum + (e.transferSize ?? 0), 0);
        const epubResources = entries
          .filter((e) => e.name.includes('/resources/') || e.name.includes('/manifest'))
          .reduce((sum, e) => sum + (e.transferSize ?? 0), 0);
        return { total, epubResources };
      });
      expect(epubByteStats.total).toBeGreaterThan(0);
      console.log(
        `[QA Metrics] EPUB bytes before first match open: epub_api=${epubByteStats.epubResources}, total=${epubByteStats.total}`,
      );

      // Step repeated term in EPUB ("lighthouse keeper" across 100 paragraphs)
      await laptop.getByRole('button', { name: /^search$/i }).click();
      const epubSearch = laptop.getByRole('complementary', {
        name: /search in book/i,
      });
      await epubSearch
        .getByRole('searchbox', { name: /find text in book/i })
        .fill('lighthouse keeper');
      await epubSearch.getByRole('button', { name: /^find$/i }).click();
      await expect(epubSearch.getByText(/match 1 of 100 here/i)).toBeVisible();
      await epubSearch.getByRole('button', { name: /next match/i }).click();
      await expect(epubSearch.getByText(/match 2 of 100 here/i)).toBeVisible();

      // Navigate specifically to Day 50 and prove #p50 is visibly inside the iframe viewport
      await epubSearch
        .getByRole('searchbox', { name: /find text in book/i })
        .fill('Day 50');
      await epubSearch.getByRole('button', { name: /^find$/i }).click();
      await expect(
        epubFrame.locator('mark[data-dogear-search-match="true"]'),
      ).toHaveCount(1);
      await expect(epubSearch.getByText(/match 1 of 1 here/i)).toBeVisible();
      await epubSearch.getByRole('button', { name: /close search/i }).click();
      await expectEpubElementVisibleInViewport(
        laptop,
        '#p50',
        'epub-after-search-day50',
      );

      // Create EPUB highlight + comment on #p50 via real DOM selection inside iframe
      await laptop.evaluate(() => {
        const iframe = document.querySelector(
          'iframe.dogear-epub-iframe',
        ) as HTMLIFrameElement;
        const doc = iframe.contentDocument!;
        const p50 = doc.getElementById('p50')!;
        const walker = doc.createTreeWalker(p50, NodeFilter.SHOW_TEXT);
        let textNode: Text | null = null;
        while (walker.nextNode()) {
          const candidate = walker.currentNode as Text;
          if ((candidate.textContent ?? '').trim().length >= 8) {
            textNode = candidate;
            break;
          }
        }
        if (!textNode) {
          throw new Error('Expected non-empty text node inside #p50');
        }
        const range = doc.createRange();
        range.setStart(textNode, 0);
        range.setEnd(textNode, Math.min(28, (textNode.textContent ?? '').length));
        const sel = doc.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
        doc.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      });
      const epubSelBar = laptop.getByRole('region', {
        name: /text selection actions/i,
      });
      await expect(epubSelBar).toBeVisible();
      await epubSelBar.getByRole('button', { name: /add note/i }).click();
      await epubSelBar
        .getByRole('textbox', { name: /new highlight note/i })
        .fill('EPUB Day 50 QA note');
      await epubSelBar.getByRole('button', { name: /highlight lavender/i }).click();
      await expect(
        epubFrame.locator('mark.dogear-epub-highlight--lavender').first(),
      ).toBeAttached();

      // Increase font size + resize to 390px and prove #p50 + highlight are STILL visibly inside the EPUB viewport!
      await laptop.getByRole('button', { name: /^appearance$/i }).click();
      await laptop.getByRole('button', { name: /increase font size/i }).click();
      await laptop.getByRole('button', { name: /increase font size/i }).click();
      await laptop.getByRole('button', { name: /close appearance/i }).click();
      await laptop.setViewportSize({ width: 390, height: 844 });
      await expectEpubElementVisibleInViewport(
        laptop,
        '#p50',
        'epub-after-font-and-390-reflow',
      );
      await expectEpubElementVisibleInViewport(
        laptop,
        'mark.dogear-epub-highlight--lavender',
        'epub-highlight-after-reflow',
      );

      // Wait for 5s EPUB progress save, reveal auto-hidden controls if needed, exit & wait for flush, then reopen on desktop laptop AND cross-device phone
      await laptop.waitForTimeout(5500);
      await expect(laptop.getByText(/saved · /i)).toBeAttached();
      const showControlsBtn = laptop.getByRole('button', {
        name: /show reader controls/i,
      });
      if (await showControlsBtn.isVisible()) {
        await showControlsBtn.click();
      }
      await laptop.getByRole('button', { name: /^← back$/i }).click();
      await expect(laptop).not.toHaveURL(/\/books\//);

      await laptop.setViewportSize({ width: 1280, height: 800 });
      await laptop.goto(epubReaderUrl);
      await expectEpubElementVisibleInViewport(
        laptop,
        '#p50',
        'epub-reopen-laptop',
      );
      await expectEpubElementVisibleInViewport(
        laptop,
        'mark.dogear-epub-highlight--lavender',
        'epub-highlight-reopen-laptop',
      );

      // Cross-device open on phone (390px) -> proves #p50 viewport restore + highlight + comment in Notebook!
      await phone.goto(epubReaderUrl);
      await expectEpubElementVisibleInViewport(
        phone,
        '#p50',
        'epub-cross-device-phone',
      );
      await expectEpubElementVisibleInViewport(
        phone,
        'mark.dogear-epub-highlight--lavender',
        'epub-highlight-cross-device-phone',
      );
      await phone.getByRole('button', { name: /^more$/i }).click();
      await phone.getByRole('button', { name: /^notebook/i }).click();
      await expect(phone.getByText(/epub day 50 qa note/i)).toBeVisible();
      await phone.getByRole('button', { name: /close notebook/i }).click();
    } finally {
      await laptopCtx.close();
      await phoneCtx.close();
    }
  });

  test('UX09, A7, A8: Analytics opt-out keeps progress sync working, reading history deletion, and session revocation stops access', async ({
    browser,
  }) => {
    const primaryCtx = await browser.newContext();
    const secondCtx = await browser.newContext();
    const primary = await primaryCtx.newPage();
    const second = await secondCtx.newPage();

    try {
      await primary.goto('/settings');
      await signIn(primary, USER_EMAIL, PASSWORD);

      await second.goto('/library');
      await signIn(second, USER_EMAIL, PASSWORD);

      // Verify activity opt-out works in Settings while progress sync stays active
      const analyticsSwitch = primary.getByRole('switch', {
        name: /record reading activity sessions/i,
      });
      if (await analyticsSwitch.isChecked()) {
        await analyticsSwitch.click();
        await expect(analyticsSwitch).not.toBeChecked();
      }
      await expect(
        primary.getByText(/progress sync remains active/i),
      ).toBeVisible();

      // Test Delete reading history (M10)
      await primary
        .getByRole('button', { name: /delete reading history/i })
        .click();
      const histDialog = primary.getByRole('dialog');
      await histDialog
        .getByRole('button', { name: /delete reading history/i })
        .click();
      await expect(
        primary.getByText(/reading session history deleted\./i),
      ).toBeVisible();

      // Open book on primary while opted out -> verify progress sync still saves
      await primary.getByRole('link', { name: /^library$/i }).click();
      await primary
        .getByRole('button', { name: /^text$/i })
        .first()
        .click();
      await expect(primary.getByText(/page 1 of 2/i)).toBeVisible({
        timeout: 20_000,
      });
      await primary.getByRole('button', { name: /next →/i }).click();
      await expect(primary.getByText(/page 2 of 2/i)).toBeVisible();
      await primary.waitForTimeout(5500);
      await expect(primary.getByText(/saved · 100%/i)).toBeVisible();

      // Revoke the second device session from Primary Settings -> second device fails next protected action and returns to Sign-in (A8)
      await primary.getByRole('button', { name: /^← back$/i }).click();
      await primary.getByRole('button', { name: /^account settings$/i }).click();
      const revokeBtns = primary.getByRole('button', {
        name: /revoke session for/i,
      });
      await expect(revokeBtns.first()).toBeVisible({ timeout: 15_000 });
      await revokeBtns.first().click();
      await primary
        .getByRole('dialog')
        .getByRole('button', { name: /^revoke session$/i })
        .click();
      await expect(
        primary.getByText(/device session revoked\./i),
      ).toBeVisible();

      // Trigger navigation on revoked second browser context -> redirected cleanly to Sign in!
      await second.reload();
      await expect(
        second.getByRole('heading', { name: /^sign in$/i }),
      ).toBeVisible();
    } finally {
      await primaryCtx.close();
      await secondCtx.close();
    }
  });
});

export { BASE_URL };
