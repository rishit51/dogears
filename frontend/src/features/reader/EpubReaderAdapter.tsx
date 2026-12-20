import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import {
  applyEpubHighlightsToRoot,
  applyEpubSearchMatchesToRoot,
  buildAnchorForElement,
  buildEpubAnchorAtOffset,
  EPUB_CLIENT_CSP,
  extractInternalResourceTarget,
  extractSurroundingContext,
  findNearestBlockInRoot,
  getBodyTextOffset,
  getCandidateBlocks,
  parseEpubAnchor,
  resolveEpubAnchorTarget,
  sanitizeEpubHtml,
  serializeEpubAnchor,
  unwrapEpubSearchMarks,
  type EpubStructuralAnchor,
} from './epubSanitizer';
import { sanitizeExternalUrl } from './externalLinks';
import { fetchEpubManifest, fetchEpubResourceText } from './readerApi';
import type {
  ActiveSearchTarget,
  EpubFontFamily,
  EpubManifestResponse,
  EpubSpineItem,
  EpubTextAlign,
  HighlightItem,
  OutlineNode,
  ReaderAdapterHandle,
  ReaderLocation,
  ReaderLocationPreview,
  ReaderMetrics,
  ReaderTextSelection,
  ReaderTheme,
  ReadingMode,
  SearchResolutionReport,
  SpreadMode,
} from './readerTypes';
import './EpubReaderAdapter.css';

export interface EpubReaderAdapterProps {
  bookId: string;
  initialSpineRef?: string | null;
  initialResourceId?: string | null;
  initialFragment?: string | null;
  initialAnchor?: string | null;
  readingMode: ReadingMode;
  spreadMode: SpreadMode;
  theme: ReaderTheme;
  fontFamily: EpubFontFamily;
  fontSize: number;
  lineHeight: number;
  margin: number;
  textAlign: EpubTextAlign;
  outline: OutlineNode[];
  highlights?: HighlightItem[];
  activeHighlightId?: string | null;
  activeSearchTarget?: ActiveSearchTarget | null;
  adapterRef?: MutableRefObject<ReaderAdapterHandle | null>;
  onMetricsChange?: (metrics: ReaderMetrics) => void;
  onLocationChange?: (location: ReaderLocation) => void;
  onInternalLinkNavigate?: (target: {
    resourceId: string;
    fragment?: string | null;
  }) => void;
  onTextSelection?: (selection: ReaderTextSelection | null) => void;
  onSelectHighlight?: (highlightId: string) => void;
  onSearchMatchReport?: (report: SearchResolutionReport) => void;
  onError?: (error: Error) => void;
  onCenterTap?: () => void;
}

const FONT_STACKS: Record<EpubFontFamily, string> = {
  serif: 'Georgia, "Times New Roman", serif',
  sans: 'Arial, system-ui, -apple-system, sans-serif',
  mono: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
};

const THEME_PALETTE: Record<ReaderTheme, { bg: string; fg: string; link: string }> = {
  light: { bg: '#ffffff', fg: '#191613', link: '#b53f0a' },
  paper: { bg: '#fff1d9', fg: '#191613', link: '#b53f0a' },
  sepia: { bg: '#ebd6b2', fg: '#191613', link: '#8f3006' },
  dark: { bg: '#1c1a20', fg: '#fff0d8', link: '#ff9460' },
  oled: { bg: '#000000', fg: '#fff0d8', link: '#ff9460' },
};

function findChapterTitle(
  nodes: OutlineNode[],
  resourceId: string,
  manifestToc: EpubManifestResponse['toc'],
): string | null {
  function walkOutline(list: OutlineNode[]): string | null {
    for (const node of list) {
      if (node.resource_id === resourceId) {
        return node.title;
      }
      if (node.children?.length) {
        const nested = walkOutline(node.children);
        if (nested) return nested;
      }
    }
    return null;
  }
  const fromOutline = walkOutline(nodes);
  if (fromOutline) {
    return fromOutline;
  }

  function walkToc(list: EpubManifestResponse['toc']): string | null {
    for (const node of list) {
      if (node.resource_id === resourceId) {
        return node.title;
      }
      if (node.children?.length) {
        const nested = walkToc(node.children);
        if (nested) return nested;
      }
    }
    return null;
  }
  return walkToc(manifestToc);
}

function computeEpubColumnMetrics(
  viewportWidth: number,
  margin: number,
  spreadActive: boolean,
): { gap: number; colWidth: number; stepWidth: number } {
  const gap = Math.max(24, margin);
  const colWidth = spreadActive
    ? Math.max(220, Math.floor((viewportWidth - gap * 4) / 2))
    : Math.max(240, viewportWidth - gap * 2);
  const stepWidth = viewportWidth;
  return { gap, colWidth, stepWidth };
}

function buildDynamicReaderCss({
  theme,
  readingMode,
  spreadActive,
  fontFamily,
  fontSize,
  lineHeight,
  margin,
  textAlign,
  viewportWidth,
  viewportHeight,
}: {
  theme: ReaderTheme;
  readingMode: ReadingMode;
  spreadActive: boolean;
  fontFamily: EpubFontFamily;
  fontSize: number;
  lineHeight: number;
  margin: number;
  textAlign: EpubTextAlign;
  viewportWidth: number;
  viewportHeight: number;
}): string {
  const colors = THEME_PALETTE[theme];
  const fontStack = FONT_STACKS[fontFamily];

  if (readingMode === 'paginated') {
    const { gap, colWidth } = computeEpubColumnMetrics(
      viewportWidth,
      margin,
      spreadActive,
    );
    const colHeight = Math.max(220, viewportHeight - 32);

    return `
      html {
        margin: 0;
        padding: 0;
        height: 100%;
        width: 100%;
        overflow: hidden;
        background: ${colors.bg};
      }
      body {
        margin: 0;
        padding: 0;
        height: 100%;
        overflow: visible;
        background: ${colors.bg};
        color: ${colors.fg};
        font-family: ${fontStack};
        font-size: ${fontSize}px;
        line-height: ${lineHeight};
        text-align: ${textAlign};
      }
      #dogear-epub-root {
        box-sizing: border-box;
        height: ${colHeight}px;
        padding: 16px ${gap}px;
        column-width: ${colWidth}px;
        column-gap: ${gap * 2}px;
        column-fill: auto;
        overflow-wrap: anywhere;
      }
      h1, h2, h3, h4, h5, h6 {
        font-family: inherit;
        line-height: 1.25;
        break-after: avoid;
      }
      pre, code {
        font-family: ${FONT_STACKS.mono};
        white-space: pre-wrap;
        break-inside: avoid;
      }
      img, svg {
        max-width: 100%;
        max-height: ${Math.max(160, colHeight - 48)}px;
        height: auto;
        break-inside: avoid;
      }
      a { color: ${colors.link}; }
      mark.dogear-epub-highlight {
        border-radius: 3px;
        padding: 0 1px;
        color: #191613;
        cursor: pointer;
      }
      mark.dogear-epub-highlight--yellow { background-color: #ffca43; }
      mark.dogear-epub-highlight--pink { background-color: #ff96b8; }
      mark.dogear-epub-highlight--mint { background-color: #86e2c1; }
      mark.dogear-epub-highlight--lavender { background-color: #a9adff; }
      mark.dogear-epub-highlight--orange { background-color: #ff8444; }
      mark.dogear-epub-highlight--active { outline: 2px solid #191613; }
      mark.dogear-epub-search-match {
        background-color: rgba(255, 112, 45, 0.28);
        color: inherit;
        border-radius: 3px;
      }
      mark.dogear-epub-search-match--active {
        background-color: #ff702d;
        color: #181411;
        outline: 2px solid #191613;
      }
    `;
  }

  return `
    html, body {
      margin: 0;
      padding: 0;
      background: ${colors.bg};
      color: ${colors.fg};
      font-family: ${fontStack};
      font-size: ${fontSize}px;
      line-height: ${lineHeight};
      text-align: ${textAlign};
    }
    #dogear-epub-root {
      box-sizing: border-box;
      max-width: 720px;
      margin: 0 auto;
      padding: 24px ${margin}px 48px;
      overflow-wrap: anywhere;
    }
    h1, h2, h3, h4, h5, h6 {
      font-family: inherit;
      line-height: 1.25;
    }
    pre, code {
      font-family: ${FONT_STACKS.mono};
      white-space: pre-wrap;
    }
    img, svg {
      max-width: 100%;
      height: auto;
    }
    a { color: ${colors.link}; }
    mark.dogear-epub-highlight {
      border-radius: 3px;
      padding: 0 1px;
      color: #191613;
      cursor: pointer;
    }
    mark.dogear-epub-highlight--yellow { background-color: #ffca43; }
    mark.dogear-epub-highlight--pink { background-color: #ff96b8; }
    mark.dogear-epub-highlight--mint { background-color: #86e2c1; }
    mark.dogear-epub-highlight--lavender { background-color: #a9adff; }
    mark.dogear-epub-highlight--orange { background-color: #ff8444; }
    mark.dogear-epub-highlight--active { outline: 2px solid #191613; }
    mark.dogear-epub-search-match {
      background-color: rgba(255, 112, 45, 0.28);
      color: inherit;
      border-radius: 3px;
    }
    mark.dogear-epub-search-match--active {
      background-color: #ff702d;
      color: #181411;
      outline: 2px solid #191613;
    }
  `;
}

/**
 * Isolated EPUB reader adapter using backend opaque resource IDs, sandboxed iframe,
 * client-side defense-in-depth sanitization, and reflow-stable structural anchors.
 */
export function EpubReaderAdapter({
  bookId,
  initialSpineRef = null,
  initialResourceId = null,
  initialFragment = null,
  initialAnchor = null,
  readingMode,
  spreadMode,
  theme,
  fontFamily,
  fontSize,
  lineHeight,
  margin,
  textAlign,
  outline,
  highlights = [],
  activeHighlightId = null,
  activeSearchTarget = null,
  adapterRef,
  onMetricsChange,
  onLocationChange,
  onInternalLinkNavigate,
  onTextSelection,
  onSelectHighlight,
  onSearchMatchReport,
  onError,
  onCenterTap,
}: EpubReaderAdapterProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const openStartMsRef = useRef<number>(0);
  const firstRenderReportedRef = useRef(false);
  const bytesTransferredRef = useRef(0);
  const loadedResourcesRef = useRef<Map<string, string>>(new Map());
  const activeAnchorRef = useRef<EpubStructuralAnchor | null>(
    parseEpubAnchor(initialAnchor),
  );
  const initialTargetRef = useRef({
    spineRef: initialSpineRef,
    resourceId: initialResourceId,
    fragment: initialFragment,
    anchor: initialAnchor,
  });
  const pendingFragmentRef = useRef<string | null>(initialFragment ?? null);
  const pendingRatioRef = useRef<number | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  const [manifest, setManifest] = useState<EpubManifestResponse | null>(null);
  const [spineIndex, setSpineIndex] = useState(0);
  const [chapter, setChapter] = useState<{ resourceId: string; html: string } | null>(null);
  const [docPageIndex, setDocPageIndex] = useState(0);
  const [docPageCount, setDocPageCount] = useState(1);
  const [firstPageRenderedMs, setFirstPageRenderedMs] = useState<number | null>(
    null,
  );
  const [containerSize, setContainerSize] = useState({
    width: 780,
    height: 640,
  });

  const onMetricsRef = useRef(onMetricsChange);
  onMetricsRef.current = onMetricsChange;
  const onLocationRef = useRef(onLocationChange);
  onLocationRef.current = onLocationChange;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onInternalLinkRef = useRef(onInternalLinkNavigate);
  onInternalLinkRef.current = onInternalLinkNavigate;
  const onTextSelectionRef = useRef(onTextSelection);
  onTextSelectionRef.current = onTextSelection;
  const onSelectHighlightRef = useRef(onSelectHighlight);
  onSelectHighlightRef.current = onSelectHighlight;
  const onSearchMatchReportRef = useRef(onSearchMatchReport);
  onSearchMatchReportRef.current = onSearchMatchReport;
  const onCenterTapRef = useRef(onCenterTap);
  onCenterTapRef.current = onCenterTap;

  const spreadActive =
    readingMode === 'paginated' &&
    spreadMode === 'two-page' &&
    containerSize.width >= 641;

  // Measure container size
  useEffect(() => {
    const el = containerRef.current;
    if (!el) {
      return;
    }
    const updateSize = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        setContainerSize({
          width: el.clientWidth,
          height: el.clientHeight,
        });
      }
    };
    updateSize();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener("resize", updateSize);
      return () => window.removeEventListener("resize", updateSize);
    }
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Load authorized EPUB manifest
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    openStartMsRef.current = performance.now();
    firstRenderReportedRef.current = false;
    bytesTransferredRef.current = 0;
    loadedResourcesRef.current.clear();
    setManifest(null);
    setChapter(null);
    setDocPageIndex(0);
    setDocPageCount(1);
    setFirstPageRenderedMs(null);

    fetchEpubManifest(bookId, controller.signal)
      .then((res) => {
        if (cancelled) {
          return;
        }
        setManifest(res);
        const initial = initialTargetRef.current;
        const parsedAnchor = parseEpubAnchor(initial.anchor);
        const targetKey =
          initial.spineRef ?? initial.resourceId ?? parsedAnchor?.resourceId ?? null;
        if (targetKey) {
          const foundIdx = res.spine.findIndex(
            (item) =>
              item.source_reference === targetKey ||
              item.resource_id === targetKey,
          );
          setSpineIndex(foundIdx >= 0 ? foundIdx : 0);
        } else {
          setSpineIndex(0);
        }
      })
      .catch((error: unknown) => {
        if (cancelled || controller.signal.aborted) {
          return;
        }
        onErrorRef.current?.(
          error instanceof Error
            ? error
            : new Error('Unable to load EPUB manifest.'),
        );
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [bookId]);

  const currentSpineItem: EpubSpineItem | null =
    manifest?.spine[spineIndex] ?? null;

  // Load current spine HTML resource via opaque resource_id
  const spineHtml = chapter && chapter.resourceId === currentSpineItem?.resource_id
    ? chapter.html : null;
  useEffect(() => {
    if (!currentSpineItem) {
      return;
    }
    const resourceId = currentSpineItem.resource_id;
    const cached = loadedResourcesRef.current.get(resourceId);
    if (cached !== undefined) {
      setChapter({ resourceId, html: cached });
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    setChapter(null);

    fetchEpubResourceText(bookId, resourceId, controller.signal)
      .then(({ html, byteLength }) => {
        if (cancelled) {
          return;
        }
        loadedResourcesRef.current.set(resourceId, html);
        bytesTransferredRef.current += byteLength;
        setChapter({ resourceId, html });
        if (!firstRenderReportedRef.current) {
          firstRenderReportedRef.current = true;
          setFirstPageRenderedMs(
            Math.max(1, Math.round(performance.now() - openStartMsRef.current)),
          );
        }
      })
      .catch((error: unknown) => {
        if (cancelled || controller.signal.aborted) {
          return;
        }
        onErrorRef.current?.(
          error instanceof Error
            ? error
            : new Error('Unable to load EPUB chapter.'),
        );
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [bookId, currentSpineItem]);

  useEffect(() => {
    onMetricsRef.current?.({
      bytesTransferred: bytesTransferredRef.current,
      pageCount: docPageCount,
      hasTextLayer: true,
      firstPageRenderedMs,
    });
  }, [docPageCount, firstPageRenderedMs, spineHtml]);

  const emitCurrentLocation = useCallback(
    (
      anchor: EpubStructuralAnchor,
      pageIdx: number,
      totalPages: number,
    ) => {
      if (!manifest || !currentSpineItem) {
        return;
      }
      const spineCount = Math.max(1, manifest.spine.length);
      const atEnd = spineIndex === spineCount - 1 && pageIdx === totalPages - 1;
      const progressPercent = atEnd ? 100 : Math.min(99,
        Math.round(((spineIndex + (pageIdx === 0 ? 0 : (pageIdx + 0.5) / totalPages)) / spineCount) * 100),
      );

      onLocationRef.current?.({
        kind: 'epub',
        spineRef:
          currentSpineItem.source_reference || currentSpineItem.resource_id,
        resourceId: currentSpineItem.resource_id,
        spineIndex,
        pageIndex: pageIdx,
        pageCount: totalPages,
        anchor: serializeEpubAnchor(anchor),
        label: `Section ${spineIndex + 1}/${spineCount} · Page ${pageIdx + 1} of ${totalPages}`,
        progressPercent,
        chapterTitle: findChapterTitle(
          outline,
          currentSpineItem.resource_id,
          manifest.toc,
        ),
      });
    },
    [currentSpineItem, manifest, outline, spineIndex],
  );

  // Measure layout pages & capture/restore structural anchor inside the iframe
  const syncReflowAndAnchor = useCallback(
    (doc: Document, mode: 'restore' | 'capture' | 'scroll', explicitPage?: number) => {
      if (!currentSpineItem) {
        return;
      }
      const rootEl = doc.getElementById('dogear-epub-root');
      const scroller = doc.documentElement;
      if (!rootEl || !scroller) {
        return;
      }

      const { stepWidth } = computeEpubColumnMetrics(
        containerSize.width,
        margin,
        spreadActive,
      );
      const scrollWidth = Math.max(rootEl.scrollWidth, scroller.scrollWidth);
      const scrollHeight = Math.max(rootEl.scrollHeight, scroller.scrollHeight);

      let totalPages = 1;
      if (readingMode === 'paginated') {
        totalPages =
          scrollWidth > stepWidth
            ? Math.max(1, Math.ceil(scrollWidth / stepWidth))
            : 1;
      } else {
        const vh = Math.max(240, containerSize.height);
        totalPages =
          scrollHeight > vh ? Math.max(1, Math.ceil(scrollHeight / vh)) : 1;
      }
      setDocPageCount(totalPages);

      let nextPageIndex = explicitPage ?? 0;
      if (mode === 'restore' && pendingRatioRef.current !== null) {
        nextPageIndex = Math.floor(pendingRatioRef.current * totalPages);
        pendingRatioRef.current = null;
        mode = 'capture';
      }

      if (mode === 'restore') {
        if (pendingFragmentRef.current) {
          const fragEl = doc.getElementById(pendingFragmentRef.current);
          pendingFragmentRef.current = null;
          if (fragEl) {
            const anchor = buildAnchorForElement(
              rootEl,
              currentSpineItem.resource_id,
              fragEl,
            );
            activeAnchorRef.current = anchor;
            if (readingMode === 'paginated') {
              const rect = fragEl.getBoundingClientRect();
              const absLeft = rect.left + scroller.scrollLeft;
              nextPageIndex = Math.max(
                0,
                Math.min(totalPages - 1, Math.floor(absLeft / stepWidth)),
              );
              scroller.scrollLeft = nextPageIndex * stepWidth;
            } else {
              fragEl.scrollIntoView?.({ block: 'start' });
            }
          }
        } else if (
          activeAnchorRef.current &&
          (activeAnchorRef.current.resourceId === currentSpineItem.resource_id ||
            activeAnchorRef.current.resourceId ===
              currentSpineItem.source_reference)
        ) {
          const targetEl = resolveEpubAnchorTarget(doc, activeAnchorRef.current);
          if (targetEl) {
            if (readingMode === 'paginated') {
              const rect = targetEl.getBoundingClientRect();
              const absLeft = rect.left + scroller.scrollLeft;
              nextPageIndex = Math.max(
                0,
                Math.min(totalPages - 1, Math.floor(absLeft / stepWidth)),
              );
              scroller.scrollLeft = nextPageIndex * stepWidth;
            } else {
              targetEl.scrollIntoView?.({ block: 'start' });
            }
          }
        } else {
          nextPageIndex = Math.max(0, Math.min(totalPages - 1, nextPageIndex));
          if (readingMode === 'paginated') {
            scroller.scrollLeft = nextPageIndex * stepWidth;
          }
        }
      } else {
        nextPageIndex = Math.max(0, Math.min(totalPages - 1, nextPageIndex));
        if (readingMode === 'paginated') {
          scroller.scrollLeft = nextPageIndex * stepWidth;
        } else {
          const vh = Math.max(240, containerSize.height);
          if (mode !== 'scroll') scroller.scrollTop = nextPageIndex * vh;
        }
        const blocks = getCandidateBlocks(rootEl);
        const visibleBlock =
          blocks.find((block) => {
            const rect = block.getBoundingClientRect();
            return readingMode === 'paginated'
              ? rect.left >= -4 && rect.left < stepWidth
              : rect.top >= -4 && rect.top < Math.max(240, containerSize.height);
          }) ??
          blocks.find((block) => {
            const rect = block.getBoundingClientRect();
            return readingMode === 'paginated'
              ? rect.right > 4 && rect.left < stepWidth
              : rect.bottom > 4;
          }) ??
          blocks[0] ??
          null;
        activeAnchorRef.current = buildAnchorForElement(
          rootEl,
          currentSpineItem.resource_id,
          visibleBlock,
        );
      }

      setDocPageIndex(nextPageIndex);
      const anchor =
        activeAnchorRef.current ??
        buildAnchorForElement(
          rootEl,
          currentSpineItem.resource_id,
          getCandidateBlocks(rootEl)[0] ?? null,
        );
      activeAnchorRef.current = anchor;
      emitCurrentLocation(anchor, nextPageIndex, totalPages);
    },
    [
      containerSize.height,
      containerSize.width,
      currentSpineItem,
      emitCurrentLocation,
      margin,
      readingMode,
      spreadActive,
    ],
  );

  // Navigation actions
  const goToPage = useCallback(
    (targetPage: number) => {
      const iframeDoc = iframeRef.current?.contentDocument;
      const clamped = Math.max(0, Math.min(docPageCount - 1, targetPage));
      if (iframeDoc) {
        syncReflowAndAnchor(iframeDoc, 'capture', clamped);
      } else {
        setDocPageIndex(clamped);
      }
    },
    [docPageCount, syncReflowAndAnchor],
  );

  const next = useCallback(() => {
    if (!manifest) {
      return;
    }
    if (docPageIndex + 1 < docPageCount) {
      goToPage(docPageIndex + 1);
      return;
    }
    if (spineIndex + 1 < manifest.spine.length) {
      activeAnchorRef.current = null;
      pendingRatioRef.current = null;
      setDocPageIndex(0);
      setSpineIndex(spineIndex + 1);
    }
  }, [docPageCount, docPageIndex, goToPage, manifest, spineIndex]);

  const prev = useCallback(() => {
    if (!manifest) {
      return;
    }
    if (docPageIndex > 0) {
      goToPage(docPageIndex - 1);
      return;
    }
    if (spineIndex > 0) {
      activeAnchorRef.current = null;
      pendingRatioRef.current = 1;
      setDocPageIndex(0);
      setSpineIndex(spineIndex - 1);
    }
  }, [docPageIndex, goToPage, manifest, spineIndex]);

  const navigateToTarget = useCallback(
    ({
      spineRef,
      resourceId,
      fragment,
      anchor,
      pageIndex,
    }: {
      pageIndex?: number | null;
      offsetRatio?: number | null;
      spineRef?: string | null;
      resourceId?: string | null;
      fragment?: string | null;
      anchor?: string | null;
    }) => {
      if (!manifest) {
        return;
      }
      const parsed = parseEpubAnchor(anchor);
      const targetKey = spineRef ?? resourceId ?? parsed?.resourceId ?? null;
      if (!targetKey) {
        if (typeof pageIndex === 'number' && pageIndex === 0) {
          pendingFragmentRef.current = null;
          activeAnchorRef.current = null;
          pendingRatioRef.current = null;
          if (spineIndex === 0) {
            const doc = iframeRef.current?.contentDocument;
            if (doc) {
              syncReflowAndAnchor(doc, 'capture', 0);
            } else {
              setDocPageIndex(0);
            }
          } else {
            setDocPageIndex(0);
            setSpineIndex(0);
          }
        }
        return;
      }
      const targetSpineIdx = manifest.spine.findIndex(
        (item) =>
          item.resource_id === targetKey || item.source_reference === targetKey,
      );
      if (targetSpineIdx < 0) {
        return;
      }
      pendingFragmentRef.current = fragment ?? null;
      activeAnchorRef.current = parsed;
      pendingRatioRef.current = null;

      if (targetSpineIdx === spineIndex) {
        const doc = iframeRef.current?.contentDocument;
        if (doc) {
          syncReflowAndAnchor(doc, 'restore');
        }
      } else {
        setDocPageIndex(0);
        setSpineIndex(targetSpineIdx);
      }
    },
    [manifest, spineIndex, syncReflowAndAnchor],
  );

  // The frame keeps its listeners across page turns.
  const navigation = useRef({ next, prev, readingMode, containerSize });
  navigation.current = { next, prev, readingMode, containerSize };

  // Write sanitized XHTML into sandboxed iframe whenever spineHtml loads
  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe || spineHtml === null || !currentSpineItem) {
      return;
    }
    const doc = iframe.contentDocument;
    if (!doc) {
      return;
    }

    const sanitized = sanitizeEpubHtml(spineHtml, bookId);
    const dynamicCss = buildDynamicReaderCss({
      theme,
      readingMode,
      spreadActive,
      fontFamily,
      fontSize,
      lineHeight,
      margin,
      textAlign,
      viewportWidth: containerSize.width,
      viewportHeight: containerSize.height,
    });

    const dir = manifest?.reading_direction === 'rtl' ? 'rtl' : 'ltr';
    const fullDoc = `<!doctype html>
<html lang="en" dir="${dir}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${EPUB_CLIENT_CSP}">
${sanitized.headLinks.join('\n')}
${sanitized.headStyles.join('\n')}
<style id="dogear-epub-style">${dynamicCss}</style>
</head>
<body>
<div id="dogear-epub-root">${sanitized.bodyHtml}</div>
</body>
</html>`;

    doc.open();
    doc.write(fullDoc);
    doc.close();

    const spinePositions = new Map<string, number>();
    for (const item of manifest?.spine ?? []) {
      if (item.source_reference) {
        spinePositions.set(item.source_reference, item.position);
      }
      if (item.resource_id) {
        spinePositions.set(item.resource_id, item.position);
      }
    }
    const rootNode = doc.getElementById('dogear-epub-root');
    if (rootNode) {
      applyEpubHighlightsToRoot(
        doc,
        rootNode,
        [currentSpineItem.source_reference, currentSpineItem.resource_id].filter(
          Boolean,
        ),
        spinePositions,
        currentSpineItem.position,
        highlights,
        activeHighlightId,
      );
    }

    const emitCurrentTextSelection = () => {
      const sel = doc.getSelection?.();
      const rootEl = doc.getElementById('dogear-epub-root');
      if (
        !sel ||
        sel.rangeCount === 0 ||
        sel.isCollapsed ||
        !rootEl
      ) {
        return;
      }
      const selectedText = sel.toString().trim();
      if (!selectedText) {
        return;
      }
      const range = sel.getRangeAt(0);
      if (
        !rootEl.contains(range.startContainer) ||
        !rootEl.contains(range.endContainer)
      ) {
        return;
      }
      const rawStart = getBodyTextOffset(
        rootEl,
        range.startContainer,
        range.startOffset,
      );
      const rawEnd = getBodyTextOffset(
        rootEl,
        range.endContainer,
        range.endOffset,
      );
      const startOffset = Math.min(rawStart, rawEnd);
      const endOffset = Math.max(rawStart, rawEnd);
      if (endOffset <= startOffset) {
        return;
      }

      const stableSpineRef =
        currentSpineItem.source_reference || currentSpineItem.resource_id;
      const startBlock = findNearestBlockInRoot(range.startContainer, rootEl);
      const endBlock = findNearestBlockInRoot(range.endContainer, rootEl);
      const startAnchor = buildEpubAnchorAtOffset(
        rootEl,
        stableSpineRef,
        startBlock,
        startOffset,
      );
      const endAnchor = buildEpubAnchorAtOffset(
        rootEl,
        stableSpineRef,
        endBlock,
        endOffset,
      );
      const fullText = rootEl.textContent ?? '';
      const ctx = extractSurroundingContext(fullText, startOffset, endOffset);
      const rangeRect = range.getBoundingClientRect?.();
      const iframeRect = iframe.getBoundingClientRect?.();
      onTextSelectionRef.current?.({
        selectedText,
        anchor: {
          kind: 'epub',
          start_spine_ref: stableSpineRef,
          end_spine_ref: stableSpineRef,
          start_anchor: startAnchor,
          end_anchor: endAnchor,
          start_offset: startOffset,
          end_offset: endOffset,
          prefix_context: ctx.prefix_context,
          suffix_context: ctx.suffix_context,
        },
        clientRect: {
          top: (iframeRect?.top ?? 0) + (rangeRect?.top ?? 80),
          left: (iframeRect?.left ?? 0) + (rangeRect?.left ?? 80),
          width: Math.max(20, rangeRect?.width ?? 120),
          height: Math.max(18, rangeRect?.height ?? 24),
        },
      });
    };

    // Intercept links, existing highlights, keyboard navigation, and tap zones safely inside the iframe
    const handleIframeClick = (event: MouseEvent) => {
      const target = event.target as Element | null;
      const link = target?.closest('a');
      if (link) {
        event.preventDefault();
        const isExternal = link.getAttribute('data-dogear-external') === 'true';
        const href = link.getAttribute('href') ?? '';
        if (isExternal) {
          const safeUrl = sanitizeExternalUrl(href);
          if (safeUrl) {
            window.open(safeUrl, '_blank', 'noopener,noreferrer');
          }
          return;
        }
        const resId = link.getAttribute('data-dogear-resource-id');
        const frag = link.getAttribute('data-dogear-fragment');
        if (resId) {
          if (onInternalLinkRef.current) {
            onInternalLinkRef.current({ resourceId: resId, fragment: frag });
          } else {
            navigateToTarget({ resourceId: resId, fragment: frag });
          }
          return;
        }
        const parsedInternal = extractInternalResourceTarget(href, bookId);
        if (parsedInternal) {
          if (onInternalLinkRef.current) {
            onInternalLinkRef.current(parsedInternal);
          } else {
            navigateToTarget(parsedInternal);
          }
          return;
        }
        if (href.startsWith('#') && href.length > 1) {
          const fragId = href.slice(1);
          if (onInternalLinkRef.current) {
            onInternalLinkRef.current({
              resourceId: currentSpineItem.resource_id,
              fragment: fragId,
            });
          } else {
            navigateToTarget({
              resourceId: currentSpineItem.resource_id,
              fragment: fragId,
            });
          }
        }
        return;
      }

      const sel = doc.getSelection?.();
      if (sel && !sel.isCollapsed && sel.toString().trim()) {
        emitCurrentTextSelection();
        return;
      }
      const markEl = target?.closest('mark[data-dogear-highlight-id]');
      if (markEl) {
        event.stopPropagation();
        const hid = markEl.getAttribute('data-dogear-highlight-id');
        if (hid) {
          onSelectHighlightRef.current?.(hid);
        }
        return;
      }
      onTextSelectionRef.current?.(null);
      if (navigation.current.readingMode === 'paginated' && navigation.current.containerSize.width > 0) {
        const relX = event.clientX / navigation.current.containerSize.width;
        if (relX < 0.24) {
          navigation.current.prev();
          return;
        }
        if (relX > 0.76) {
          navigation.current.next();
          return;
        }
      }
      onCenterTapRef.current?.();
    };

    const handleIframeKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'ArrowRight' || event.key === 'PageDown') {
        event.preventDefault();
        navigation.current.next();
      } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault();
        navigation.current.prev();
      }
    };

    const handleIframeTouchStart = (event: TouchEvent) => {
      if (event.touches.length === 1) {
        touchStartRef.current = {
          x: event.touches[0].clientX,
          y: event.touches[0].clientY,
        };
      }
    };

    const handleIframeMouseUp = () => {
      emitCurrentTextSelection();
    };

    const handleIframeKeyUp = (event: KeyboardEvent) => {
      if (event.shiftKey || event.key === 'Shift') {
        emitCurrentTextSelection();
      }
    };

    const handleIframeTouchEnd = (event: TouchEvent) => {
      const start = touchStartRef.current;
      touchStartRef.current = null;
      if (
        !start ||
        navigation.current.readingMode !== 'paginated' ||
        event.changedTouches.length !== 1
      ) {
        const sel = doc.getSelection?.();
        if (sel && !sel.isCollapsed && sel.toString().trim()) {
          emitCurrentTextSelection();
        }
        return;
      }
      const sel = doc.getSelection?.();
      if (sel && !sel.isCollapsed && sel.toString().trim()) {
        emitCurrentTextSelection();
        return;
      }
      const dx = event.changedTouches[0].clientX - start.x;
      const dy = event.changedTouches[0].clientY - start.y;
      if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        if (dx < 0) {
          navigation.current.next();
        } else {
          navigation.current.prev();
        }
      }
    };

    doc.addEventListener('click', handleIframeClick);
    doc.addEventListener('mouseup', handleIframeMouseUp);
    doc.addEventListener('keyup', handleIframeKeyUp);
    doc.addEventListener('keydown', handleIframeKeyDown);
    doc.addEventListener('touchstart', handleIframeTouchStart);
    doc.addEventListener('touchend', handleIframeTouchEnd);

    syncReflowAndAnchor(doc, 'restore');

    return () => {
      doc.removeEventListener('click', handleIframeClick);
      doc.removeEventListener('mouseup', handleIframeMouseUp);
      doc.removeEventListener('keyup', handleIframeKeyUp);
      doc.removeEventListener('keydown', handleIframeKeyDown);
      doc.removeEventListener('touchstart', handleIframeTouchStart);
      doc.removeEventListener('touchend', handleIframeTouchEnd);
    };
    // Dynamic style updates and highlight re-wrapping run in dedicated effects below
    // so updates never rewrite the whole iframe DOM or drop text selection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, currentSpineItem, spineHtml]);

  // Re-wrap EPUB highlights without rewriting the iframe DOM when highlights or selection state changes
  useEffect(() => {
    const doc = iframeRef.current?.contentDocument;
    const rootNode = doc?.getElementById('dogear-epub-root');
    if (!doc || !rootNode || !currentSpineItem || !manifest) {
      return;
    }
    const spinePositions = new Map<string, number>();
    for (const item of manifest.spine) {
      if (item.source_reference) {
        spinePositions.set(item.source_reference, item.position);
      }
      if (item.resource_id) {
        spinePositions.set(item.resource_id, item.position);
      }
    }
    applyEpubHighlightsToRoot(
      doc,
      rootNode,
      [currentSpineItem.source_reference, currentSpineItem.resource_id].filter(
        Boolean,
      ),
      spinePositions,
      currentSpineItem.position,
      highlights,
      activeHighlightId,
    );
  }, [activeHighlightId, currentSpineItem, highlights, manifest, spineHtml]);

  // Resolve and mark exact search occurrences in EPUB spine DOM (with safe empty fallback)
  useEffect(() => {
    const doc = iframeRef.current?.contentDocument;
    const rootNode = doc?.getElementById('dogear-epub-root');
    if (!doc || !rootNode || !currentSpineItem) {
      return;
    }

    if (!activeSearchTarget) {
      unwrapEpubSearchMarks(rootNode);
      return;
    }

    const matchesTarget =
      activeSearchTarget.position === currentSpineItem.position ||
      (activeSearchTarget.sourceReference !== null &&
        activeSearchTarget.sourceReference === currentSpineItem.source_reference) ||
      (activeSearchTarget.resourceId !== null &&
        activeSearchTarget.resourceId === currentSpineItem.resource_id);

    if (!matchesTarget) {
      unwrapEpubSearchMarks(rootNode);
      return;
    }

    const report = applyEpubSearchMatchesToRoot(
      doc,
      rootNode,
      activeSearchTarget.query,
      activeSearchTarget.occurrenceIndex,
    );
    if (report.activeElement) {
      const scroller = doc.documentElement;
      const blockEl =
        findNearestBlockInRoot(rootNode, report.activeElement) ??
        report.activeElement;
      const anchor = buildAnchorForElement(
        rootNode,
        currentSpineItem.resource_id,
        blockEl,
      );
      activeAnchorRef.current = anchor;

      if (readingMode === 'paginated' && scroller) {
        const { stepWidth } = computeEpubColumnMetrics(
          containerSize.width,
          margin,
          spreadActive,
        );
        const scrollWidth = Math.max(rootNode.scrollWidth, scroller.scrollWidth);
        const totalPages =
          scrollWidth > stepWidth
            ? Math.max(1, Math.ceil(scrollWidth / stepWidth))
            : 1;
        const rect = report.activeElement.getBoundingClientRect();
        const absLeft = rect.left + scroller.scrollLeft;
        const pageCol = Math.max(
          0,
          Math.min(totalPages - 1, Math.floor(absLeft / stepWidth)),
        );
        scroller.scrollLeft = pageCol * stepWidth;
        setDocPageCount(totalPages);
        setDocPageIndex(pageCol);
        emitCurrentLocation(anchor, pageCol, totalPages);
      } else if (scroller) {
        report.activeElement.scrollIntoView?.({ block: 'center' });
        const vh = Math.max(240, containerSize.height);
        const scrollHeight = Math.max(
          rootNode.scrollHeight,
          scroller.scrollHeight,
        );
        const totalPages =
          scrollHeight > vh ? Math.max(1, Math.ceil(scrollHeight / vh)) : 1;
        const pageIdx = Math.max(
          0,
          Math.min(totalPages - 1, Math.floor(scroller.scrollTop / vh)),
        );
        setDocPageCount(totalPages);
        setDocPageIndex(pageIdx);
        emitCurrentLocation(anchor, pageIdx, totalPages);
      }
    }
    onSearchMatchReportRef.current?.({
      count: report.count,
      resolved: report.resolved,
    });
  }, [
    activeSearchTarget,
    containerSize.height,
    containerSize.width,
    currentSpineItem,
    emitCurrentLocation,
    highlights,
    margin,
    readingMode,
    spineHtml,
    spreadActive,
  ]);

  // Reflow cleanly on typography/theme/layout/viewport changes while keeping structural anchor
  useEffect(() => {
    const doc = iframeRef.current?.contentDocument;
    const styleEl = doc?.getElementById('dogear-epub-style');
    if (spineHtml === null || !doc || !styleEl) {
      return;
    }

    const css = buildDynamicReaderCss({
      theme,
      readingMode,
      spreadActive,
      fontFamily,
      fontSize,
      lineHeight,
      margin,
      textAlign,
      viewportWidth: containerSize.width,
      viewportHeight: containerSize.height,
    });

    if (styleEl.textContent === css) return;
    styleEl.textContent = css;
    syncReflowAndAnchor(doc, 'restore');
  }, [
    containerSize.height,
    containerSize.width,
    fontFamily,
    fontSize,
    lineHeight,
    margin,
    readingMode,
    spreadActive,
    spineHtml,
    syncReflowAndAnchor,
    textAlign,
    theme,
  ]);

  useEffect(() => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc || readingMode !== 'scroll' || spineHtml === null) return;
    const trackScroll = () => {
      const el = doc.documentElement;
      const height = Math.max(240, containerSize.height);
      const atBottom = el.scrollTop + height >= el.scrollHeight - 1;
      const page = atBottom ? docPageCount - 1 : Math.floor(el.scrollTop / height);
      if (page !== docPageIndex) syncReflowAndAnchor(doc, 'scroll', page);
    };
    doc.addEventListener('scroll', trackScroll);
    return () => doc.removeEventListener('scroll', trackScroll);
  }, [containerSize.height, docPageCount, docPageIndex, readingMode, spineHtml, syncReflowAndAnchor]);

  const previewAtPercent = useCallback(
    (percent: number): ReaderLocationPreview => {
      const bounded = Math.max(0, Math.min(100, percent));
      const spineCount = manifest?.spine.length ?? 1;
      const targetSpine =
        spineCount <= 1
          ? 0
          : Math.min(
              spineCount - 1,
              Math.floor((bounded / 100) * spineCount),
            );
      const spineItem = manifest?.spine[targetSpine];
      const chapterTitle =
        spineItem && manifest
          ? findChapterTitle(outline, spineItem.resource_id, manifest.toc)
          : null;
      return {
        pageIndex: 0,
        spineIndex: targetSpine,
        label: `Section ${targetSpine + 1} of ${spineCount}`,
        progressPercent: Math.round(bounded),
        chapterTitle,
      };
    },
    [manifest, outline],
  );

  const commitPercent = useCallback(
    (percent: number) => {
      const preview = previewAtPercent(percent);
      const targetSpine = preview.spineIndex ?? 0;
      const ratio = (preview.progressPercent / 100) * (manifest?.spine.length ?? 1) - targetSpine;
      pendingFragmentRef.current = null;
      if (targetSpine === spineIndex) {
        goToPage(Math.floor(ratio * docPageCount));
      } else {
        activeAnchorRef.current = null;
        pendingRatioRef.current = ratio;
        setDocPageIndex(0);
        setSpineIndex(targetSpine);
      }
    },
    [docPageCount, goToPage, manifest, previewAtPercent, spineIndex],
  );

  const handleContainerClick = () => {
    onCenterTapRef.current?.();
  };

  useMemo(() => {
    return null;
  }, []);

  useLayoutEffect(() => {
    if (!adapterRef) {
      return;
    }
    adapterRef.current = {
      goToPage,
      navigateToTarget,
      next,
      prev,
      previewAtPercent,
      commitPercent,
      destroy: () => {
        loadedResourcesRef.current.clear();
      },
    };
    return () => {
      adapterRef.current = null;
    };
  }, [
    adapterRef,
    commitPercent,
    goToPage,
    navigateToTarget,
    next,
    prev,
    previewAtPercent,
  ]);

  return (
    <div
      ref={containerRef}
      className="dogear-epub-viewport"
      onClick={handleContainerClick}
      data-testid="epub-viewport"
    >
      <iframe
        ref={iframeRef}
        title={manifest?.title ?? 'EPUB document'}
        sandbox="allow-same-origin"
        className="dogear-epub-iframe"
      />
    </div>
  );
}
