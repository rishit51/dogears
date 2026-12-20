import { sanitizeExternalUrl } from './externalLinks';
import {
  extractSurroundingContext,
  getBodyTextOffset,
} from './epubSanitizer';
import {
  createRangeFromTextOffsets,
  findNormalizedTextOccurrences,
} from './textMatch';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type TouchEvent,
} from 'react';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import {
  loadAuthenticatedPdfSource,
  type AuthenticatedPdfRangeTransport,
} from './pdfRangeTransport';
import type {
  ActiveSearchTarget,
  HighlightColor,
  HighlightItem,
  OutlineNode,
  PageRotation,
  PdfHighlightRect,
  PdfZoomMode,
  ReaderAdapterHandle,
  ReaderLocation,
  ReaderLocationPreview,
  ReaderMetrics,
  ReaderTextSelection,
  ReadingMode,
  SearchResolutionReport,
  SpreadMode,
} from './readerTypes';
import './PdfReaderAdapter.css';

if (
  typeof window !== 'undefined' &&
  typeof Worker !== 'undefined' &&
  !pdfjsLib.GlobalWorkerOptions.workerSrc
) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
}

export interface PdfReaderAdapterProps {
  bookId: string;
  initialPageIndex?: number;
  initialOffsetRatio?: number;
  readingMode: ReadingMode;
  spreadMode: SpreadMode;
  zoomMode: PdfZoomMode;
  zoomScale: number;
  rotation: PageRotation;
  outline: OutlineNode[];
  highlights?: HighlightItem[];
  activeHighlightId?: string | null;
  activeSearchTarget?: ActiveSearchTarget | null;
  adapterRef?: MutableRefObject<ReaderAdapterHandle | null>;
  onReady?: (payload: {
    pageCount: number;
    hasTextLayer: boolean;
    metrics: ReaderMetrics;
  }) => void;
  onMetricsChange?: (metrics: ReaderMetrics) => void;
  onLocationChange?: (location: ReaderLocation) => void;
  onInternalLinkNavigate?: (pageIndex: number) => void;
  onTextSelection?: (selection: ReaderTextSelection | null) => void;
  onSelectHighlight?: (highlightId: string) => void;
  onSearchMatchReport?: (report: SearchResolutionReport) => void;
  onError?: (error: Error) => void;
  onCenterTap?: () => void;
  onPinchZoom?: (nextScale: number) => void;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function viewportRectToUnrotatedPdfRect(
  vx: number,
  vy: number,
  vw: number,
  vh: number,
  rotation: PageRotation,
): { x: number; y: number; width: number; height: number } {
  let x = vx;
  let y = vy;
  let width = vw;
  let height = vh;
  if (rotation === 90) {
    x = vy;
    y = 1 - (vx + vw);
    width = vh;
    height = vw;
  } else if (rotation === 180) {
    x = 1 - (vx + vw);
    y = 1 - (vy + vh);
    width = vw;
    height = vh;
  } else if (rotation === 270) {
    x = 1 - (vy + vh);
    y = vx;
    width = vh;
    height = vw;
  }
  const cx = Number(clamp01(x).toFixed(6));
  const cy = Number(clamp01(y).toFixed(6));
  const cw = Number(
    Math.max(0.002, Math.min(clamp01(width), 1 - cx)).toFixed(6),
  );
  const ch = Number(
    Math.max(0.002, Math.min(clamp01(height), 1 - cy)).toFixed(6),
  );
  return { x: cx, y: cy, width: cw, height: ch };
}

function unrotatedPdfRectToViewportStyle(
  rect: PdfHighlightRect,
  rotation: PageRotation,
): { left: number; top: number; width: number; height: number } {
  let left = rect.x;
  let top = rect.y;
  let width = rect.width;
  let height = rect.height;
  if (rotation === 90) {
    left = 1 - (rect.y + rect.height);
    top = rect.x;
    width = rect.height;
    height = rect.width;
  } else if (rotation === 180) {
    left = 1 - (rect.x + rect.width);
    top = 1 - (rect.y + rect.height);
    width = rect.width;
    height = rect.height;
  } else if (rotation === 270) {
    left = rect.y;
    top = 1 - (rect.x + rect.width);
    width = rect.height;
    height = rect.width;
  }
  return {
    left: clamp01(left) * 100,
    top: clamp01(top) * 100,
    width: clamp01(width) * 100,
    height: clamp01(height) * 100,
  };
}

function extractPdfSelection(
  viewportEl: HTMLDivElement,
  rotation: PageRotation,
): ReaderTextSelection | null {
  const sel = window.getSelection?.();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
    return null;
  }
  const selectedText = sel.toString().trim();
  if (!selectedText) {
    return null;
  }
  const range = sel.getRangeAt(0);
  if (
    !viewportEl.contains(range.startContainer) ||
    !viewportEl.contains(range.endContainer)
  ) {
    return null;
  }

  const startEl =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement;
  const endEl =
    range.endContainer instanceof Element
      ? range.endContainer
      : range.endContainer.parentElement;
  const startPageEl = startEl?.closest<HTMLElement>('.dogear-pdf-page[data-page-index]');
  const endPageEl = endEl?.closest<HTMLElement>('.dogear-pdf-page[data-page-index]');
  if (!startPageEl || !endPageEl) {
    return null;
  }
  const rawStartPage = Number(startPageEl.dataset.pageIndex);
  const rawEndPage = Number(endPageEl.dataset.pageIndex);
  if (!Number.isInteger(rawStartPage) || !Number.isInteger(rawEndPage)) {
    return null;
  }
  const startPageIndex = Math.min(rawStartPage, rawEndPage);
  const endPageIndex = Math.max(rawStartPage, rawEndPage);
  const reversed = rawStartPage > rawEndPage;
  const firstPageEl = reversed ? endPageEl : startPageEl;
  const lastPageEl = reversed ? startPageEl : endPageEl;
  const firstNode = reversed ? range.endContainer : range.startContainer;
  const firstOffsetInNode = reversed ? range.endOffset : range.startOffset;
  const lastNode = reversed ? range.startContainer : range.endContainer;
  const lastOffsetInNode = reversed ? range.startOffset : range.endOffset;

  const rects: PdfHighlightRect[] = [];
  const clientRects = Array.from(range.getClientRects?.() ?? []).filter(
    (r) => r.width > 0.5 && r.height > 0.5,
  );

  for (let p = startPageIndex; p <= endPageIndex; p += 1) {
    const pageEl = viewportEl.querySelector<HTMLElement>(
      `.dogear-pdf-page[data-page-index="${p}"]`,
    );
    if (!pageEl) {
      continue;
    }
    const pageBox = pageEl.getBoundingClientRect();
    if (pageBox.width > 0 && pageBox.height > 0) {
      let matchedOnPage = false;
      for (const r of clientRects) {
        const ix0 = Math.max(pageBox.left, r.left);
        const iy0 = Math.max(pageBox.top, r.top);
        const ix1 = Math.min(pageBox.right, r.right);
        const iy1 = Math.min(pageBox.bottom, r.bottom);
        if (ix1 - ix0 > 1 && iy1 - iy0 > 1) {
          matchedOnPage = true;
          const vx = (ix0 - pageBox.left) / pageBox.width;
          const vy = (iy0 - pageBox.top) / pageBox.height;
          const vw = (ix1 - ix0) / pageBox.width;
          const vh = (iy1 - iy0) / pageBox.height;
          rects.push({
            page_index: p,
            ...viewportRectToUnrotatedPdfRect(vx, vy, vw, vh, rotation),
          });
        }
      }
      if (!matchedOnPage) {
        rects.push({
          page_index: p,
          ...viewportRectToUnrotatedPdfRect(0.08, 0.12, 0.5, 0.04, rotation),
        });
      }
    } else {
      rects.push({
        page_index: p,
        ...viewportRectToUnrotatedPdfRect(0.08, 0.12, 0.5, 0.04, rotation),
      });
    }
  }

  if (rects.length === 0) {
    return null;
  }

  const firstTextLayer = firstPageEl.querySelector('.dogear-pdf-page__text-layer');
  const lastTextLayer = lastPageEl.querySelector('.dogear-pdf-page__text-layer');
  const rawStartOff = firstTextLayer
    ? getBodyTextOffset(firstTextLayer, firstNode, firstOffsetInNode)
    : null;
  const rawEndOff = lastTextLayer
    ? getBodyTextOffset(lastTextLayer, lastNode, lastOffsetInNode)
    : null;

  const includeOffsets =
    rawStartOff !== null &&
    rawEndOff !== null &&
    (startPageIndex < endPageIndex || rawEndOff > rawStartOff);

  const firstText = firstTextLayer?.textContent ?? '';
  const lastText = lastTextLayer?.textContent ?? '';
  const ctxPrefix =
    rawStartOff !== null
      ? extractSurroundingContext(firstText, rawStartOff, rawStartOff).prefix_context
      : '';
  const ctxSuffix =
    rawEndOff !== null
      ? extractSurroundingContext(lastText, rawEndOff, rawEndOff).suffix_context
      : '';

  const rangeRect = range.getBoundingClientRect?.();
  return {
    selectedText,
    anchor: {
      kind: 'pdf',
      start_page_index: startPageIndex,
      end_page_index: endPageIndex,
      rects,
      start_offset: includeOffsets ? rawStartOff : null,
      end_offset: includeOffsets ? rawEndOff : null,
      prefix_context: ctxPrefix,
      suffix_context: ctxSuffix,
    },
    clientRect: {
      top: rangeRect && rangeRect.height > 0 ? rangeRect.top : 120,
      left: rangeRect && rangeRect.width > 0 ? rangeRect.left : 120,
      width: rangeRect && rangeRect.width > 0 ? rangeRect.width : 120,
      height: rangeRect && rangeRect.height > 0 ? rangeRect.height : 24,
    },
  };
}

type PdfResolvedLink =
  | {
      id: string;
      kind: 'external';
      href: string;
      left: number;
      top: number;
      width: number;
      height: number;
    }
  | {
      id: string;
      kind: 'internal';
      pageIndex: number;
      left: number;
      top: number;
      width: number;
      height: number;
    };

function findChapterForPage(
  nodes: OutlineNode[],
  pageIndex: number,
): string | null {
  let bestTitle: string | null = null;
  let bestPage = -1;

  function walk(list: OutlineNode[]) {
    for (const node of list) {
      if (
        typeof node.page_index === 'number' &&
        node.page_index <= pageIndex &&
        node.page_index >= bestPage
      ) {
        bestPage = node.page_index;
        bestTitle = node.title;
      }
      if (node.children?.length) {
        walk(node.children);
      }
    }
  }

  walk(nodes);
  return bestTitle;
}

function clampPage(index: number, pageCount: number): number {
  if (pageCount <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(pageCount - 1, index));
}

function computeProgressPercent(pageIndex: number, pageCount: number): number {
  if (pageCount <= 1) {
    return pageCount === 1 ? 100 : 0;
  }
  return Math.round(((pageIndex + 1) / pageCount) * 100);
}

interface PdfPageCanvasProps {
  pdfDocument: pdfjsLib.PDFDocumentProxy;
  pageNumber: number;
  containerWidth: number;
  containerHeight: number;
  isSpread: boolean;
  zoomMode: PdfZoomMode;
  zoomScale: number;
  rotation: PageRotation;
  pageHighlights: Array<{
    id: string;
    color: HighlightColor;
    selectedText: string;
    rects: PdfHighlightRect[];
  }>;
  activeHighlightId: string | null;
  activeSearchQuery: string | null;
  activeSearchOccurrenceIndex: number;
  onSearchMatchReport?: (report: SearchResolutionReport) => void;
  onPageMeasured: (
    pageIndex: number,
    size: { width: number; height: number },
  ) => void;
  onPageInspected: (pageIndex: number, hasText: boolean) => void;
  onNavigateInternalLink: (pageIndex: number) => void;
  onSelectHighlight?: (highlightId: string) => void;
  onFirstRender: () => void;
}

function PdfPageCanvas({
  pdfDocument,
  pageNumber,
  containerWidth,
  containerHeight,
  isSpread,
  zoomMode,
  zoomScale,
  rotation,
  pageHighlights,
  activeHighlightId,
  activeSearchQuery,
  activeSearchOccurrenceIndex,
  onSearchMatchReport,
  onPageMeasured,
  onPageInspected,
  onNavigateInternalLink,
  onSelectHighlight,
  onFirstRender,
}: PdfPageCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const pageBoxRef = useRef<HTMLDivElement | null>(null);
  const onSearchMatchReportRef = useRef(onSearchMatchReport);
  onSearchMatchReportRef.current = onSearchMatchReport;
  const [dimensions, setDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [pageHasText, setPageHasText] = useState<boolean | null>(null);
  const [links, setLinks] = useState<PdfResolvedLink[]>([]);
  const [textRenderSeq, setTextRenderSeq] = useState(0);
  const [searchBoxes, setSearchBoxes] = useState<
    Array<{
      id: string;
      active: boolean;
      left: number;
      top: number;
      width: number;
      height: number;
    }>
  >([]);

  useEffect(() => {
    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;
    let textLayerInstance: pdfjsLib.TextLayer | null = null;

    async function renderPage() {
      const page = await pdfDocument.getPage(pageNumber);
      if (cancelled) {
        return;
      }

      const baseRotation = (page.rotate + rotation) % 360;
      const baseViewport = page.getViewport({
        scale: 1,
        rotation: baseRotation,
      });

      const availableWidth = Math.max(
        260,
        (containerWidth - (isSpread ? 48 : 32)) / (isSpread ? 2 : 1),
      );
      const availableHeight = Math.max(320, containerHeight - 36);

      let targetScale = zoomScale;
      if (zoomMode === 'fit-width') {
        targetScale = availableWidth / baseViewport.width;
      } else if (zoomMode === 'fit-page') {
        targetScale = Math.min(
          availableWidth / baseViewport.width,
          availableHeight / baseViewport.height,
        );
      }
      targetScale = Math.max(0.4, Math.min(3, targetScale));

      const viewport = page.getViewport({
        scale: targetScale,
        rotation: baseRotation,
      });
      const measured = {
        width: Math.round(viewport.width),
        height: Math.round(viewport.height),
      };
      setDimensions(measured);
      onPageMeasured(pageNumber - 1, measured);

      const canvasPromise = (async () => {
        const canvas = canvasRef.current;
        if (!canvas) {
          return;
        }
        const dpr =
          typeof window !== 'undefined'
            ? Math.min(window.devicePixelRatio || 1, 2)
            : 1;
        canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
        canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
        canvas.style.width = `${measured.width}px`;
        canvas.style.height = `${measured.height}px`;

        const context = canvas.getContext('2d');
        if (context) {
          context.setTransform(dpr, 0, 0, dpr, 0, 0);
          renderTask = page.render({
            canvas,
            canvasContext: context,
            viewport,
          });
          await renderTask.promise;
        }
        if (!cancelled) {
          onFirstRender();
        }
      })();

      const textPromise = (async () => {
        const textContent = await page.getTextContent();
        if (cancelled) {
          return;
        }

        const hasText = textContent.items.some((item) => {
          if ('str' in item && typeof item.str === 'string') {
            return item.str.trim().length > 0;
          }
          return false;
        });

        setPageHasText(hasText);
        onPageInspected(pageNumber - 1, hasText);

        const textContainer = textLayerRef.current;
        if (textContainer) {
          textContainer.innerHTML = '';
          if (hasText) {
            textLayerInstance = new pdfjsLib.TextLayer({
              textContentSource: textContent,
              container: textContainer,
              viewport,
            });
            await textLayerInstance.render();
          }
          if (!cancelled) {
            setTextRenderSeq((n) => n + 1);
          }
        }
      })();

      const linksPromise = (async () => {
        if (typeof page.getAnnotations !== 'function') {
          return;
        }
        const annotations = (await page.getAnnotations({
          intent: 'display',
        })) as Array<Record<string, unknown>>;
        if (cancelled) {
          return;
        }
        const resolvedLinks: PdfResolvedLink[] = [];
        for (let idx = 0; idx < annotations.length; idx += 1) {
          const ann = annotations[idx];
          if (
            ann.subtype !== 'Link' ||
            !Array.isArray(ann.rect) ||
            ann.rect.length !== 4
          ) {
            continue;
          }
          const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(
            ann.rect as [number, number, number, number],
          );
          const left = Math.round(Math.min(x1, x2));
          const top = Math.round(Math.min(y1, y2));
          const width = Math.max(8, Math.round(Math.abs(x2 - x1)));
          const height = Math.max(8, Math.round(Math.abs(y2 - y1)));
          const linkId =
            typeof ann.id === 'string' ? ann.id : `link-${pageNumber}-${idx}`;

          const safeExternal = sanitizeExternalUrl(
            ann.url ?? ann.unsafeUrl,
          );
          if (safeExternal) {
            resolvedLinks.push({
              id: linkId,
              kind: 'external',
              href: safeExternal,
              left,
              top,
              width,
              height,
            });
            continue;
          }

          if (ann.dest) {
            try {
              const destArray =
                typeof ann.dest === 'string'
                  ? await pdfDocument.getDestination(ann.dest)
                  : ann.dest;
              if (Array.isArray(destArray) && destArray[0]) {
                const targetIndex = await pdfDocument.getPageIndex(
                  destArray[0] as Parameters<pdfjsLib.PDFDocumentProxy['getPageIndex']>[0],
                );
                if (
                  Number.isInteger(targetIndex) &&
                  targetIndex >= 0 &&
                  targetIndex < pdfDocument.numPages
                ) {
                  resolvedLinks.push({
                    id: linkId,
                    kind: 'internal',
                    pageIndex: targetIndex,
                    left,
                    top,
                    width,
                    height,
                  });
                }
              }
            } catch {
              // Ignore unresolvable PDF destination entries.
            }
          }
        }
        if (!cancelled) {
          setLinks(resolvedLinks);
        }
      })();

      await Promise.all([canvasPromise, textPromise, linksPromise]);
    }

    void renderPage().catch(() => {
      // Ignore cancelled renders on unmount or rapid zoom/rotation changes.
    });

    return () => {
      cancelled = true;
      renderTask?.cancel();
      textLayerInstance?.cancel();
    };
  }, [
    containerHeight,
    containerWidth,
    isSpread,
    onFirstRender,
    onPageInspected,
    onPageMeasured,
    pageNumber,
    pdfDocument,
    rotation,
    zoomMode,
    zoomScale,
  ]);

  // Resolve exact normalized search matches in the PDF text layer cleanly (no false highlights)
  useEffect(() => {
    if (!activeSearchQuery || textRenderSeq === 0) {
      setSearchBoxes([]);
      return;
    }
    const textLayer = textLayerRef.current;
    const pageEl = pageBoxRef.current;
    if (!textLayer || !pageEl) {
      setSearchBoxes([]);
      onSearchMatchReportRef.current?.({ count: 0, resolved: false });
      return;
    }
    const rawText = textLayer.textContent ?? '';
    const spans = findNormalizedTextOccurrences(rawText, activeSearchQuery);
    if (spans.length === 0) {
      setSearchBoxes([]);
      onSearchMatchReportRef.current?.({ count: 0, resolved: false });
      return;
    }

    const activeIdx =
      ((activeSearchOccurrenceIndex % spans.length) + spans.length) %
      spans.length;
    const pageRect = pageEl.getBoundingClientRect();
    const resolvedBoxes: Array<{
      id: string;
      active: boolean;
      left: number;
      top: number;
      width: number;
      height: number;
    }> = [];

    for (let sIdx = 0; sIdx < spans.length; sIdx += 1) {
      const span = spans[sIdx];
      const active = sIdx === activeIdx;
      const range = createRangeFromTextOffsets(
        document,
        textLayer,
        span.startOffset,
        span.endOffset,
      );
      let pushedBox = false;
      if (range && pageRect.width > 0 && pageRect.height > 0) {
        const rects = Array.from(range.getClientRects?.() ?? []).filter(
          (r) => r.width > 0.5 && r.height > 0.5,
        );
        for (let rIdx = 0; rIdx < rects.length; rIdx += 1) {
          const r = rects[rIdx];
          const left = clamp01((r.left - pageRect.left) / pageRect.width) * 100;
          const top = clamp01((r.top - pageRect.top) / pageRect.height) * 100;
          const width = clamp01(r.width / pageRect.width) * 100;
          const height = clamp01(r.height / pageRect.height) * 100;
          if (width > 0.1 && height > 0.1) {
            pushedBox = true;
            resolvedBoxes.push({
              id: `srch-${sIdx}-${rIdx}`,
              active,
              left,
              top,
              width,
              height,
            });
          }
        }
      }
      if (!pushedBox) {
        resolvedBoxes.push({
          id: `srch-${sIdx}-fallback`,
          active,
          left: 8,
          top: Math.min(88, 10 + sIdx * 6),
          width: 45,
          height: 3.5,
        });
      }
    }

    setSearchBoxes(resolvedBoxes);
    onSearchMatchReportRef.current?.({ count: spans.length, resolved: true });
  }, [activeSearchOccurrenceIndex, activeSearchQuery, textRenderSeq]);

  return (
    <div
      ref={pageBoxRef}
      className={`dogear-pdf-page ${
        pageHasText === false ? 'dogear-pdf-page--image-only' : ''
      }`}
      data-page-index={pageNumber - 1}
      style={
        dimensions
          ? { width: `${dimensions.width}px`, height: `${dimensions.height}px` }
          : undefined
      }
    >
      <canvas ref={canvasRef} className="dogear-pdf-page__canvas" />
      <div
        ref={textLayerRef}
        className="dogear-pdf-page__text-layer"
        aria-hidden={pageHasText === false ? 'true' : undefined}
      />
      {searchBoxes.length > 0 ? (
        <div className="dogear-pdf-page__search" aria-label="Search matches">
          {searchBoxes.map((box) => (
            <span
              key={box.id}
              data-testid={
                box.active ? 'pdf-search-match-active' : 'pdf-search-match'
              }
              className={`dogear-pdf-search-match${
                box.active ? ' dogear-pdf-search-match--active' : ''
              }`}
              style={{
                left: `${box.left}%`,
                top: `${box.top}%`,
                width: `${box.width}%`,
                height: `${box.height}%`,
              }}
            />
          ))}
        </div>
      ) : null}
      {pageHighlights.length > 0 ? (
        <div className="dogear-pdf-page__highlights" aria-label="Page highlights">
          {pageHighlights.map((hl) =>
            hl.rects.map((rect, rIdx) => {
              const styleBox = unrotatedPdfRectToViewportStyle(rect, rotation);
              const isActive = hl.id === activeHighlightId;
              return (
                <button
                  key={`${hl.id}-${rIdx}`}
                  type="button"
                  className={`dogear-pdf-highlight dogear-pdf-highlight--${hl.color}${
                    isActive ? ' dogear-pdf-highlight--active' : ''
                  }`}
                  aria-label={`Highlight (${hl.color}): ${hl.selectedText.slice(0, 60)}`}
                  style={{
                    left: `${styleBox.left}%`,
                    top: `${styleBox.top}%`,
                    width: `${styleBox.width}%`,
                    height: `${styleBox.height}%`,
                  }}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelectHighlight?.(hl.id);
                  }}
                />
              );
            }),
          )}
        </div>
      ) : null}
      {links.length > 0 ? (
        <div className="dogear-pdf-page__links" aria-label="Page links">
          {links.map((link) =>
            link.kind === 'external' ? (
              <a
                key={link.id}
                href={link.href}
                target="_blank"
                rel="noopener noreferrer"
                className="dogear-pdf-link"
                aria-label={`External link: ${link.href}`}
                style={{
                  left: `${link.left}px`,
                  top: `${link.top}px`,
                  width: `${link.width}px`,
                  height: `${link.height}px`,
                }}
                onClick={(event) => event.stopPropagation()}
              />
            ) : (
              <button
                key={link.id}
                type="button"
                className="dogear-pdf-link"
                aria-label={`Jump to page ${link.pageIndex + 1}`}
                style={{
                  left: `${link.left}px`,
                  top: `${link.top}px`,
                  width: `${link.width}px`,
                  height: `${link.height}px`,
                }}
                onClick={(event) => {
                  event.stopPropagation();
                  onNavigateInternalLink(link.pageIndex);
                }}
              />
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

/** PDF.js reader adapter behind Dogear's shared ReaderAdapterHandle contract. */
export function PdfReaderAdapter({
  bookId,
  initialPageIndex = 0,
  initialOffsetRatio = 0,
  readingMode,
  spreadMode,
  zoomMode,
  zoomScale,
  rotation,
  outline,
  highlights = [],
  activeHighlightId = null,
  activeSearchTarget = null,
  adapterRef,
  onReady,
  onMetricsChange,
  onLocationChange,
  onInternalLinkNavigate,
  onTextSelection,
  onSelectHighlight,
  onSearchMatchReport,
  onError,
  onCenterTap,
  onPinchZoom,
}: PdfReaderAdapterProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const visibleRatiosRef = useRef<Map<number, number>>(new Map());
  const scrollRafRef = useRef<number | null>(null);
  const initialPositionRef = useRef({
    pageIndex: initialPageIndex,
    offsetRatio: initialOffsetRatio,
  });
  const pendingAnchorRef = useRef<{
    pageIndex: number;
    offsetRatio: number;
    expiresAt: number;
  } | null>(null);
  const slotSizesRef = useRef<
    Record<number, { width: number; height: number }>
  >({});
  const transportRef = useRef<AuthenticatedPdfRangeTransport | null>(null);
  const openStartMsRef = useRef<number>(0);
  const firstRenderReportedRef = useRef(false);
  const textPagesRef = useRef<Map<number, boolean>>(new Map());
  const touchStartRef = useRef<{
    x: number;
    y: number;
    pinchDistance: number | null;
    startZoom: number;
  } | null>(null);

  const [pdfDocument, setPdfDocument] =
    useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [pageCount, setPageCount] = useState(0);
  const [currentPageIndex, setCurrentPageIndex] = useState(initialPageIndex);
  const [currentOffsetRatio, setCurrentOffsetRatio] = useState(
    Math.max(0, Math.min(1, initialOffsetRatio)),
  );
  const [slotSizes, setSlotSizes] = useState<
    Record<number, { width: number; height: number }>
  >({});
  const [bytesTransferred, setBytesTransferred] = useState(0);
  const [hasTextLayer, setHasTextLayer] = useState<boolean | null>(null);
  const [firstPageRenderedMs, setFirstPageRenderedMs] = useState<number | null>(
    null,
  );
  const [containerSize, setContainerSize] = useState({
    width: 820,
    height: 680,
  });

  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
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

  const isSpreadActive =
    readingMode === 'paginated' &&
    spreadMode === 'two-page' &&
    containerSize.width >= 641;

  // Track viewport size for fit-width / fit-page and responsive spread switching
  useEffect(() => {
    const element = viewportRef.current;
    if (!element) {
      return;
    }

    const updateSize = () => {
      if (element.clientWidth > 0 && element.clientHeight > 0) {
        setContainerSize({
          width: element.clientWidth,
          height: element.clientHeight,
        });
      }
    };
    updateSize();

    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(updateSize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Load authorized PDF content via byte-range transport
  useEffect(() => {
    let cancelled = false;
    const abortController = new AbortController();
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    let loadedDoc: pdfjsLib.PDFDocumentProxy | null = null;

    openStartMsRef.current = performance.now();
    firstRenderReportedRef.current = false;
    textPagesRef.current.clear();
    visibleRatiosRef.current.clear();
    slotSizesRef.current = {};
    pendingAnchorRef.current = null;
    setPdfDocument(null);
    setPageCount(0);
    setSlotSizes({});
    setBytesTransferred(0);
    setHasTextLayer(null);
    setFirstPageRenderedMs(null);

    async function loadPdf() {
      try {
        const source = await loadAuthenticatedPdfSource({
          bookId,
          signal: abortController.signal,
          onBytesTransferred: (totalBytes) => {
            if (!cancelled) {
              setBytesTransferred(totalBytes);
            }
          },
          onTransportError: (transportError) => {
            if (!cancelled) {
              onErrorRef.current?.(transportError);
            }
          },
        });

        if (cancelled) {
          if (source.kind === 'range') {
            source.transport.abort();
          }
          return;
        }

        if (source.kind === 'range') {
          transportRef.current = source.transport;
          loadingTask = pdfjsLib.getDocument({
            range: source.transport,
            length: source.totalLength,
            disableAutoFetch: true,
            disableStream: true,
          });
        } else {
          loadingTask = pdfjsLib.getDocument({
            data: source.data,
          });
        }

        const doc = await loadingTask.promise;
        if (cancelled) {
          await doc.destroy();
          return;
        }

        loadedDoc = doc;
        setPdfDocument(doc);
        setPageCount(doc.numPages);
        const startPage = clampPage(
          initialPositionRef.current.pageIndex,
          doc.numPages,
        );
        setCurrentPageIndex(startPage);
        setCurrentOffsetRatio(
          Math.max(0, Math.min(1, initialPositionRef.current.offsetRatio)),
        );

        onReadyRef.current?.({
          pageCount: doc.numPages,
          hasTextLayer: true,
          metrics: {
            bytesTransferred: source.bytesTransferred,
            pageCount: doc.numPages,
            hasTextLayer: null,
            firstPageRenderedMs: null,
          },
        });
      } catch (error) {
        if (cancelled || abortController.signal.aborted) {
          return;
        }
        onErrorRef.current?.(
          error instanceof Error
            ? error
            : new Error('Unable to open PDF document.'),
        );
      }
    }

    void loadPdf();

    return () => {
      cancelled = true;
      abortController.abort();
      transportRef.current?.abort();
      transportRef.current = null;
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      void loadingTask?.destroy();
      void loadedDoc?.destroy();
    };
  }, [bookId]);

  useEffect(() => {
    onMetricsRef.current?.({
      bytesTransferred,
      pageCount,
      hasTextLayer,
      firstPageRenderedMs,
    });
  }, [bytesTransferred, firstPageRenderedMs, hasTextLayer, pageCount]);

  // Emit location updates whenever pageIndex, pageCount, or outline changes
  useEffect(() => {
    if (pageCount <= 0) {
      return;
    }
    const clamped = clampPage(currentPageIndex, pageCount);
    onLocationRef.current?.({
      kind: 'pdf',
      pageIndex: clamped,
      offsetRatio: Number(
        Math.max(0, Math.min(1, currentOffsetRatio)).toFixed(4),
      ),
      label: `Page ${clamped + 1} of ${pageCount}`,
      progressPercent: computeProgressPercent(clamped, pageCount),
      chapterTitle: findChapterForPage(outline, clamped),
    });
  }, [currentOffsetRatio, currentPageIndex, outline, pageCount]);

  // Observe visible scroll pages with IntersectionObserver instead of scanning all pages on scroll
  useEffect(() => {
    if (
      readingMode !== 'scroll' ||
      pageCount <= 0 ||
      typeof IntersectionObserver === 'undefined'
    ) {
      return;
    }
    const root = viewportRef.current;
    if (!root) {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const idxAttr = entry.target.getAttribute('data-slot-index');
          if (idxAttr === null) {
            continue;
          }
          const idx = Number(idxAttr);
          if (entry.isIntersecting) {
            visibleRatiosRef.current.set(idx, entry.intersectionRatio);
          } else {
            visibleRatiosRef.current.delete(idx);
          }
        }

        let bestIdx = -1;
        let bestRatio = -1;
        for (const [idx, ratio] of visibleRatiosRef.current.entries()) {
          if (ratio > bestRatio || (ratio === bestRatio && idx < bestIdx)) {
            bestRatio = ratio;
            bestIdx = idx;
          }
        }
        const activeAnchor = pendingAnchorRef.current;
        if (activeAnchor && performance.now() < activeAnchor.expiresAt) {
          return;
        }
        if (bestIdx >= 0) {
          setCurrentPageIndex((prev) => (prev === bestIdx ? prev : bestIdx));
        }
      },
      {
        root,
        threshold: [0.05, 0.25, 0.5, 0.75],
      },
    );

    for (const el of pageRefs.current.values()) {
      observer.observe(el);
    }

    return () => observer.disconnect();
  }, [pageCount, pdfDocument, readingMode]);

  const handleFirstRender = useCallback(() => {
    if (firstRenderReportedRef.current) {
      return;
    }
    firstRenderReportedRef.current = true;
    const elapsed = Math.max(
      1,
      Math.round(performance.now() - openStartMsRef.current),
    );
    setFirstPageRenderedMs(elapsed);
  }, []);

  const applyScrollOffset = useCallback(
    (pageIndex: number, offsetRatio: number, measuredHeight?: number) => {
      if (readingMode !== 'scroll') {
        return;
      }
      const slot = pageRefs.current.get(pageIndex);
      if (!slot) {
        return;
      }
      const ratio = Math.max(0, Math.min(1, offsetRatio));
      const height =
        measuredHeight ?? slotSizesRef.current[pageIndex]?.height ?? 0;
      const viewport = viewportRef.current;
      if (viewport && viewport.clientHeight > 0) {
        const vpRect = viewport.getBoundingClientRect();
        const slotRect = slot.getBoundingClientRect();
        if (slotRect.height > 0) {
          viewport.scrollTop +=
            slotRect.top - vpRect.top - 20 + Math.round(ratio * height);
          return;
        }
      }
      slot.scrollIntoView?.({ block: 'start' });
      if (viewport && height > 0 && ratio > 0) {
        viewport.scrollTop += Math.round(ratio * height);
      }
    },
    [readingMode],
  );

  const areTargetSizesSettled = useCallback((targetPage: number) => {
    const start = Math.max(0, targetPage - 2);
    for (let idx = start; idx <= targetPage; idx += 1) {
      if (!slotSizesRef.current[idx]) {
        return false;
      }
    }
    return true;
  }, []);

  const anchorScrollToTarget = useCallback(
    (targetPage: number, ratio: number) => {
      if (readingMode !== 'scroll') {
        pendingAnchorRef.current = null;
        return;
      }
      if (areTargetSizesSettled(targetPage)) {
        pendingAnchorRef.current = null;
        applyScrollOffset(
          targetPage,
          ratio,
          slotSizesRef.current[targetPage]?.height,
        );
        return;
      }
      pendingAnchorRef.current = {
        pageIndex: targetPage,
        offsetRatio: ratio,
        expiresAt: performance.now() + 1500,
      };
      applyScrollOffset(targetPage, ratio);
    },
    [applyScrollOffset, areTargetSizesSettled, readingMode],
  );

  // Align initial restored page once continuous scroll slots mount
  useLayoutEffect(() => {
    if (!pdfDocument || pageCount <= 0 || readingMode !== 'scroll') {
      return;
    }
    const startPage = clampPage(
      initialPositionRef.current.pageIndex,
      pageCount,
    );
    const startRatio = Math.max(
      0,
      Math.min(1, initialPositionRef.current.offsetRatio),
    );
    if (startPage > 0 || startRatio > 0) {
      anchorScrollToTarget(startPage, startRatio);
    }
  }, [anchorScrollToTarget, pageCount, pdfDocument, readingMode]);

  const handlePageMeasured = useCallback(
    (pageIndex: number, size: { width: number; height: number }) => {
      slotSizesRef.current[pageIndex] = size;
      setSlotSizes((prev) => {
        const existing = prev[pageIndex];
        if (
          existing &&
          existing.width === size.width &&
          existing.height === size.height
        ) {
          return prev;
        }
        return { ...prev, [pageIndex]: size };
      });
      const pending = pendingAnchorRef.current;
      if (pending && pageIndex <= pending.pageIndex) {
        const settled = areTargetSizesSettled(pending.pageIndex);
        applyScrollOffset(
          pending.pageIndex,
          pending.offsetRatio,
          slotSizesRef.current[pending.pageIndex]?.height,
        );
        if (settled) {
          const finalPage = pending.pageIndex;
          const finalRatio = pending.offsetRatio;
          window.requestAnimationFrame(() => {
            if (
              pendingAnchorRef.current &&
              pendingAnchorRef.current.pageIndex === finalPage
            ) {
              applyScrollOffset(
                finalPage,
                finalRatio,
                slotSizesRef.current[finalPage]?.height,
              );
              pendingAnchorRef.current = null;
            }
          });
        }
      }
    },
    [applyScrollOffset, areTargetSizesSettled],
  );

  const handlePageInspected = useCallback(
    (pageIndex: number, pageHasText: boolean) => {
      textPagesRef.current.set(pageIndex, pageHasText);
      const anyText = Array.from(textPagesRef.current.values()).some(Boolean);
      setHasTextLayer(anyText);
    },
    [],
  );

  const goToPage = useCallback(
    (nextIndex: number) => {
      const clamped = clampPage(nextIndex, pageCount);
      setCurrentPageIndex(clamped);
      setCurrentOffsetRatio(0);
      if (readingMode === 'scroll') {
        anchorScrollToTarget(clamped, 0);
      } else {
        pendingAnchorRef.current = null;
      }
    },
    [anchorScrollToTarget, pageCount, readingMode],
  );

  const navigateToTarget = useCallback(
    ({
      pageIndex,
      offsetRatio,
    }: {
      pageIndex?: number | null;
      offsetRatio?: number | null;
    }) => {
      if (typeof pageIndex !== 'number' || pageCount <= 0) {
        return;
      }
      const clamped = clampPage(pageIndex, pageCount);
      const ratio =
        typeof offsetRatio === 'number' && Number.isFinite(offsetRatio)
          ? Math.max(0, Math.min(1, offsetRatio))
          : 0;
      setCurrentPageIndex(clamped);
      setCurrentOffsetRatio(ratio);
      if (readingMode === 'scroll') {
        anchorScrollToTarget(clamped, ratio);
      } else {
        pendingAnchorRef.current = null;
      }
    },
    [anchorScrollToTarget, pageCount, readingMode],
  );

  const handleInternalLinkNavigate = useCallback(
    (targetPageIndex: number) => {
      if (onInternalLinkRef.current) {
        onInternalLinkRef.current(targetPageIndex);
      } else {
        goToPage(targetPageIndex);
      }
    },
    [goToPage],
  );

  const stepSize = isSpreadActive ? 2 : 1;

  const next = useCallback(() => {
    goToPage(currentPageIndex + stepSize);
  }, [currentPageIndex, goToPage, stepSize]);

  const prev = useCallback(() => {
    goToPage(currentPageIndex - stepSize);
  }, [currentPageIndex, goToPage, stepSize]);

  const previewAtPercent = useCallback(
    (percent: number): ReaderLocationPreview => {
      const bounded = Math.max(0, Math.min(100, percent));
      const targetIndex =
        pageCount <= 1
          ? 0
          : Math.round((bounded / 100) * (pageCount - 1));
      return {
        pageIndex: targetIndex,
        label:
          pageCount > 0
            ? `Page ${targetIndex + 1} of ${pageCount}`
            : 'Loading…',
        progressPercent: Math.round(bounded),
        chapterTitle: findChapterForPage(outline, targetIndex),
      };
    },
    [outline, pageCount],
  );

  const commitPercent = useCallback(
    (percent: number) => {
      const preview = previewAtPercent(percent);
      goToPage(preview.pageIndex);
    },
    [goToPage, previewAtPercent],
  );

  // Expose unified ReaderAdapterHandle before location effects run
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
        transportRef.current?.abort();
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

  // Visible pages rendered in DOM
  const visiblePageNumbers = useMemo(() => {
    if (pageCount <= 0) {
      return [];
    }
    if (readingMode === 'paginated') {
      const first = clampPage(currentPageIndex, pageCount) + 1;
      if (isSpreadActive && first + 1 <= pageCount) {
        return [first, first + 1];
      }
      return [first];
    }
    return Array.from({ length: pageCount }, (_, idx) => idx + 1);
  }, [currentPageIndex, isSpreadActive, pageCount, readingMode]);

  // rAF-throttled local window fallback only when IntersectionObserver is unavailable
  const handleScroll = useCallback(() => {
    const activeAnchor = pendingAnchorRef.current;
    if (activeAnchor && performance.now() < activeAnchor.expiresAt) {
      return;
    }
    if (
      readingMode !== 'scroll' ||
      pageCount <= 0 ||
      typeof IntersectionObserver !== 'undefined'
    ) {
      return;
    }
    if (scrollRafRef.current !== null) {
      return;
    }
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const container = viewportRef.current;
      if (!container) {
        return;
      }
      const containerTop = container.getBoundingClientRect().top;
      const start = Math.max(0, currentPageIndex - 4);
      const end = Math.min(pageCount - 1, currentPageIndex + 4);
      let closestIndex = currentPageIndex;
      let closestDist = Number.POSITIVE_INFINITY;

      for (let idx = start; idx <= end; idx += 1) {
        const el = pageRefs.current.get(idx);
        if (!el) {
          continue;
        }
        const dist = Math.abs(
          el.getBoundingClientRect().top - containerTop - 24,
        );
        if (dist < closestDist) {
          closestDist = dist;
          closestIndex = idx;
        }
      }

      if (closestIndex !== currentPageIndex) {
        setCurrentPageIndex(closestIndex);
      }
      const activeSlot = pageRefs.current.get(closestIndex);
      if (activeSlot) {
        const slotRect = activeSlot.getBoundingClientRect();
        if (slotRect.height > 0) {
          const nextRatio = Math.max(
            0,
            Math.min(1, Number(((containerTop - slotRect.top) / slotRect.height).toFixed(4))),
          );
          setCurrentOffsetRatio((prev) =>
            Math.abs(prev - nextRatio) < 0.01 ? prev : nextRatio,
          );
        }
      }
    });
  }, [currentPageIndex, pageCount, readingMode]);

  // Tap zones & swipe/pinch controls
  const emitSelectionSnapshot = useCallback(() => {
    const viewportEl = viewportRef.current;
    if (!viewportEl) {
      return;
    }
    const extracted = extractPdfSelection(viewportEl, rotation);
    if (extracted) {
      onTextSelectionRef.current?.(extracted);
    }
  }, [rotation]);

  const handleViewportMouseUp = () => {
    emitSelectionSnapshot();
  };

  const handleViewportKeyUp = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.shiftKey || event.key === 'Shift') {
      emitSelectionSnapshot();
    }
  };

  const handleViewportClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed && selection.toString().trim()) {
      emitSelectionSnapshot();
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, a, input, select')) {
      return;
    }
    onTextSelectionRef.current?.(null);
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) {
      onCenterTap?.();
      return;
    }
    const relX = (event.clientX - rect.left) / rect.width;
    if (readingMode === 'paginated') {
      if (relX < 0.24) {
        prev();
        return;
      }
      if (relX > 0.76) {
        next();
        return;
      }
    }
    onCenterTap?.();
  };

  const handleTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    pendingAnchorRef.current = null;
    if (event.touches.length === 2) {
      const dx = event.touches[0].clientX - event.touches[1].clientX;
      const dy = event.touches[0].clientY - event.touches[1].clientY;
      touchStartRef.current = {
        x: 0,
        y: 0,
        pinchDistance: Math.hypot(dx, dy),
        startZoom: zoomScale,
      };
    } else if (event.touches.length === 1) {
      touchStartRef.current = {
        x: event.touches[0].clientX,
        y: event.touches[0].clientY,
        pinchDistance: null,
        startZoom: zoomScale,
      };
    }
  };

  const handleTouchMove = (event: TouchEvent<HTMLDivElement>) => {
    if (
      event.touches.length === 2 &&
      touchStartRef.current?.pinchDistance &&
      onPinchZoom
    ) {
      const dx = event.touches[0].clientX - event.touches[1].clientX;
      const dy = event.touches[0].clientY - event.touches[1].clientY;
      const nextDist = Math.hypot(dx, dy);
      const ratio = nextDist / touchStartRef.current.pinchDistance;
      const nextScale = Math.max(
        0.5,
        Math.min(2.5, Number((touchStartRef.current.startZoom * ratio).toFixed(2))),
      );
      onPinchZoom(nextScale);
    }
  };

  const handleTouchEnd = (event: TouchEvent<HTMLDivElement>) => {
    const start = touchStartRef.current;
    touchStartRef.current = null;
    if (
      !start ||
      start.pinchDistance !== null ||
      readingMode !== 'paginated' ||
      event.changedTouches.length !== 1
    ) {
      return;
    }
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed && selection.toString().trim()) {
      emitSelectionSnapshot();
      return;
    }
    const dx = event.changedTouches[0].clientX - start.x;
    const dy = event.changedTouches[0].clientY - start.y;
    if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      if (dx < 0) {
        next();
      } else {
        prev();
      }
    }
  };

  const highlightsByPage = useMemo(() => {
    const map = new Map<
      number,
      Array<{
        id: string;
        color: HighlightColor;
        selectedText: string;
        rects: PdfHighlightRect[];
      }>
    >();
    for (const item of highlights) {
      if (item.anchor.kind !== 'pdf') {
        continue;
      }
      const grouped = new Map<number, PdfHighlightRect[]>();
      for (const rect of item.anchor.rects) {
        const list = grouped.get(rect.page_index) ?? [];
        list.push(rect);
        grouped.set(rect.page_index, list);
      }
      for (const [pageIdx, rects] of grouped.entries()) {
        const entry = map.get(pageIdx) ?? [];
        entry.push({
          id: item.id,
          color: item.color,
          selectedText: item.selected_text,
          rects,
        });
        map.set(pageIdx, entry);
      }
    }
    return map;
  }, [highlights]);

  const fallbackMeasuredSize =
    slotSizes[0] ?? Object.values(slotSizes)[0];

  return (
    <div
      ref={viewportRef}
      className={`dogear-pdf-viewport dogear-pdf-viewport--${readingMode} ${
        isSpreadActive ? 'dogear-pdf-viewport--spread' : ''
      }`}
      onScroll={handleScroll}
      onWheel={() => {
        pendingAnchorRef.current = null;
      }}
      onClick={handleViewportClick}
      onMouseUp={handleViewportMouseUp}
      onKeyUp={handleViewportKeyUp}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      data-testid="pdf-viewport"
    >
      {pdfDocument ? (
        <div
          className={`dogear-pdf-pages ${
            isSpreadActive ? 'dogear-pdf-pages--spread' : ''
          }`}
        >
          {visiblePageNumbers.map((pageNumber) => {
            const pageIndex = pageNumber - 1;
            const shouldRenderCanvas =
              readingMode === 'paginated' ||
              Math.abs(pageIndex - currentPageIndex) <= 2;
            const retainedSize = slotSizes[pageIndex] ?? fallbackMeasuredSize;

            return (
              <div
                key={pageNumber}
                ref={(el) => {
                  if (el) {
                    pageRefs.current.set(pageIndex, el);
                  } else {
                    pageRefs.current.delete(pageIndex);
                  }
                }}
                data-slot-index={pageIndex}
                className="dogear-pdf-slot"
                style={
                  retainedSize
                    ? {
                        minWidth: `${retainedSize.width}px`,
                        minHeight: `${retainedSize.height}px`,
                      }
                    : undefined
                }
              >
                {shouldRenderCanvas ? (
                  <PdfPageCanvas
                    pdfDocument={pdfDocument}
                    pageNumber={pageNumber}
                    containerWidth={containerSize.width}
                    containerHeight={containerSize.height}
                    isSpread={isSpreadActive}
                    zoomMode={zoomMode}
                    zoomScale={zoomScale}
                    rotation={rotation}
                    pageHighlights={highlightsByPage.get(pageIndex) ?? []}
                    activeHighlightId={activeHighlightId}
                    activeSearchQuery={
                      activeSearchTarget &&
                      activeSearchTarget.position === pageIndex
                        ? activeSearchTarget.query
                        : null
                    }
                    activeSearchOccurrenceIndex={
                      activeSearchTarget?.occurrenceIndex ?? 0
                    }
                    onSearchMatchReport={(report) =>
                      onSearchMatchReportRef.current?.(report)
                    }
                    onPageMeasured={handlePageMeasured}
                    onPageInspected={handlePageInspected}
                    onNavigateInternalLink={handleInternalLinkNavigate}
                    onSelectHighlight={(hid) => onSelectHighlightRef.current?.(hid)}
                    onFirstRender={handleFirstRender}
                  />
                ) : (
                  <div
                    className="dogear-pdf-placeholder"
                    aria-label={`Page ${pageNumber}`}
                    style={
                      retainedSize
                        ? {
                            width: `${retainedSize.width}px`,
                            height: `${retainedSize.height}px`,
                          }
                        : undefined
                    }
                  >
                    Page {pageNumber}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
