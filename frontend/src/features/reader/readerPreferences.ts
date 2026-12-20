import type {
  EpubFontFamily,
  EpubTextAlign,
  HighlightColor,
  PageRotation,
  PdfZoomMode,
  ReaderPreferences,
  ReaderTheme,
  ReadingMode,
  SpreadMode,
} from './readerTypes';

export const DEFAULT_READER_PREFERENCES: ReaderPreferences = {
  theme: 'paper',
  pdfMode: 'scroll',
  pdfSpread: 'single',
  pdfZoomMode: 'fit-width',
  pdfZoomScale: 1,
  pdfRotation: 0,
  epubMode: 'paginated',
  epubSpread: 'single',
  epubFontFamily: 'serif',
  epubFontSize: 22,
  epubLineHeight: 1.7,
  epubMargin: 32,
  epubTextAlign: 'left',
  lastHighlightColor: 'yellow',
};

const VALID_THEMES = new Set<ReaderTheme>([
  'light',
  'paper',
  'sepia',
  'dark',
  'oled',
]);
const VALID_MODES = new Set<ReadingMode>(['scroll', 'paginated']);
const VALID_SPREADS = new Set<SpreadMode>(['single', 'two-page']);
const VALID_ZOOM_MODES = new Set<PdfZoomMode>([
  'fit-width',
  'fit-page',
  'custom',
]);
const VALID_ROTATIONS = new Set<PageRotation>([0, 90, 180, 270]);
const VALID_EPUB_FONTS = new Set<EpubFontFamily>(['serif', 'sans', 'mono']);
const VALID_EPUB_ALIGNS = new Set<EpubTextAlign>(['left', 'justify']);
const VALID_HIGHLIGHT_COLORS = new Set<HighlightColor>([
  'yellow',
  'pink',
  'mint',
  'lavender',
  'orange',
]);

function getStorageKey(userId: string): string {
  return `dogear.reader.prefs.${userId}`;
}

export function loadReaderPreferences(userId: string): ReaderPreferences {
  if (typeof window === 'undefined' || !userId) {
    return { ...DEFAULT_READER_PREFERENCES };
  }
  try {
    const raw = window.localStorage.getItem(getStorageKey(userId));
    if (!raw) {
      return { ...DEFAULT_READER_PREFERENCES };
    }
    const parsed = JSON.parse(raw) as Partial<ReaderPreferences>;
    return {
      theme:
        parsed.theme && VALID_THEMES.has(parsed.theme)
          ? parsed.theme
          : DEFAULT_READER_PREFERENCES.theme,
      pdfMode:
        parsed.pdfMode && VALID_MODES.has(parsed.pdfMode)
          ? parsed.pdfMode
          : DEFAULT_READER_PREFERENCES.pdfMode,
      pdfSpread:
        parsed.pdfSpread && VALID_SPREADS.has(parsed.pdfSpread)
          ? parsed.pdfSpread
          : DEFAULT_READER_PREFERENCES.pdfSpread,
      pdfZoomMode:
        parsed.pdfZoomMode && VALID_ZOOM_MODES.has(parsed.pdfZoomMode)
          ? parsed.pdfZoomMode
          : DEFAULT_READER_PREFERENCES.pdfZoomMode,
      pdfZoomScale:
        typeof parsed.pdfZoomScale === 'number' &&
        parsed.pdfZoomScale >= 0.5 &&
        parsed.pdfZoomScale <= 2.5
          ? parsed.pdfZoomScale
          : DEFAULT_READER_PREFERENCES.pdfZoomScale,
      pdfRotation:
        parsed.pdfRotation !== undefined &&
        VALID_ROTATIONS.has(parsed.pdfRotation)
          ? parsed.pdfRotation
          : DEFAULT_READER_PREFERENCES.pdfRotation,
      epubMode:
        parsed.epubMode && VALID_MODES.has(parsed.epubMode)
          ? parsed.epubMode
          : DEFAULT_READER_PREFERENCES.epubMode,
      epubSpread:
        parsed.epubSpread && VALID_SPREADS.has(parsed.epubSpread)
          ? parsed.epubSpread
          : DEFAULT_READER_PREFERENCES.epubSpread,
      epubFontFamily:
        parsed.epubFontFamily && VALID_EPUB_FONTS.has(parsed.epubFontFamily)
          ? parsed.epubFontFamily
          : DEFAULT_READER_PREFERENCES.epubFontFamily,
      epubFontSize:
        typeof parsed.epubFontSize === 'number' &&
        parsed.epubFontSize >= 16 &&
        parsed.epubFontSize <= 40
          ? parsed.epubFontSize
          : DEFAULT_READER_PREFERENCES.epubFontSize,
      epubLineHeight:
        typeof parsed.epubLineHeight === 'number' &&
        parsed.epubLineHeight >= 1.2 &&
        parsed.epubLineHeight <= 2.2
          ? parsed.epubLineHeight
          : DEFAULT_READER_PREFERENCES.epubLineHeight,
      epubMargin:
        typeof parsed.epubMargin === 'number' &&
        parsed.epubMargin >= 12 &&
        parsed.epubMargin <= 72
          ? parsed.epubMargin
          : DEFAULT_READER_PREFERENCES.epubMargin,
      epubTextAlign:
        parsed.epubTextAlign && VALID_EPUB_ALIGNS.has(parsed.epubTextAlign)
          ? parsed.epubTextAlign
          : DEFAULT_READER_PREFERENCES.epubTextAlign,
      lastHighlightColor:
        parsed.lastHighlightColor &&
        VALID_HIGHLIGHT_COLORS.has(parsed.lastHighlightColor)
          ? parsed.lastHighlightColor
          : DEFAULT_READER_PREFERENCES.lastHighlightColor,
    };
  } catch {
    return { ...DEFAULT_READER_PREFERENCES };
  }
}

export function saveReaderPreferences(
  userId: string,
  prefs: ReaderPreferences,
): void {
  if (typeof window === 'undefined' || !userId) {
    return;
  }
  try {
    window.localStorage.setItem(getStorageKey(userId), JSON.stringify(prefs));
  } catch {
    // Ignore storage write errors in restricted contexts.
  }
}
