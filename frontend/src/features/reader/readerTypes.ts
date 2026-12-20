export type ReaderFormat = 'PDF' | 'EPUB';

export type ReadingMode = 'scroll' | 'paginated';
export type SpreadMode = 'single' | 'two-page';
export type ReaderTheme = 'light' | 'paper' | 'sepia' | 'dark' | 'oled';
export type PdfZoomMode = 'fit-width' | 'fit-page' | 'custom';
export type PageRotation = 0 | 90 | 180 | 270;
export type EpubFontFamily = 'serif' | 'sans' | 'mono';
export type EpubTextAlign = 'left' | 'justify';
export type HighlightColor = 'yellow' | 'pink' | 'mint' | 'lavender' | 'orange';
export type AnnotationSort = 'created_desc' | 'created_asc';

export interface PdfHighlightRect {
  page_index: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PdfHighlightAnchor {
  kind: 'pdf';
  start_page_index: number;
  end_page_index: number;
  rects: PdfHighlightRect[];
  start_offset?: number | null;
  end_offset?: number | null;
  prefix_context?: string;
  suffix_context?: string;
}

export interface EpubHighlightAnchor {
  kind: 'epub';
  start_spine_ref: string;
  end_spine_ref: string;
  start_anchor: string;
  end_anchor: string;
  start_offset: number;
  end_offset: number;
  prefix_context?: string;
  suffix_context?: string;
}

export type HighlightAnchor = PdfHighlightAnchor | EpubHighlightAnchor;

export interface HighlightItem {
  id: string;
  book_id: string;
  selected_text: string;
  anchor: HighlightAnchor;
  color: HighlightColor;
  comment: string | null;
  created_at: string;
  updated_at: string;
}

export interface PaginatedHighlights {
  items: HighlightItem[];
  next_cursor: string | null;
}

export interface PdfBookmarkPosition {
  kind: 'pdf';
  page_index: number;
}

export interface EpubBookmarkPosition {
  kind: 'epub';
  spine_ref: string;
  anchor: string;
}

export type BookmarkPosition = PdfBookmarkPosition | EpubBookmarkPosition;

export type BookmarkPositionInput =
  | {
      kind: 'pdf';
      page_index: number;
      offset_ratio?: number | null;
    }
  | {
      kind: 'epub';
      spine_ref: string;
      anchor: string;
      page_index?: number | null;
      page_count?: number | null;
      spine_index?: number | null;
    };

export interface BookmarkItem {
  id: string;
  book_id: string;
  name: string | null;
  position: BookmarkPosition;
  created_at: string;
  updated_at: string;
}

export interface PaginatedBookmarks {
  items: BookmarkItem[];
  next_cursor: string | null;
}

export interface ReaderTextSelection {
  selectedText: string;
  anchor: HighlightAnchor;
  clientRect: {
    top: number;
    left: number;
    width: number;
    height: number;
  };
}

export interface OutlineNode {
  id?: string;
  title: string;
  /** Zero-based page index for PDF outlines when known. */
  page_index?: number | null;
  /** Target href/fragment for EPUB or named destination. */
  href?: string | null;
  /** Opaque backend EPUB resource_id for EPUB outline nodes. */
  resource_id?: string | null;
  /** Fragment identifier within an EPUB resource. */
  fragment?: string | null;
  children?: OutlineNode[];
}

export interface EpubManifestResource {
  resource_id: string;
  href: string;
  source_reference: string;
  media_type: string;
  properties: string[];
}

export interface EpubSpineItem {
  position: number;
  manifest_id: string;
  resource_id: string;
  href: string;
  source_reference: string;
  media_type: string;
  linear: boolean;
  properties: string[];
}

export interface EpubTocNode {
  id: string;
  title: string;
  resource_id: string | null;
  fragment: string | null;
  href: string | null;
  source_reference: string | null;
  children: EpubTocNode[];
}

export interface EpubManifestResponse {
  book_id: string;
  title: string;
  author: string | null;
  reading_direction: 'ltr' | 'rtl' | string;
  spine: EpubSpineItem[];
  resources: EpubManifestResource[];
  toc: EpubTocNode[];
}

export type ReaderLocation =
  | {
      kind: 'pdf';
      pageIndex: number;
      offsetRatio: number;
      label: string;
      progressPercent: number;
      chapterTitle?: string | null;
    }
  | {
      kind: 'epub';
      spineRef: string;
      resourceId?: string;
      spineIndex: number;
      pageIndex: number;
      pageCount: number;
      anchor: string;
      label: string;
      progressPercent: number;
      chapterTitle?: string | null;
    };

export interface PdfReadingPosition {
  kind: 'pdf';
  page_index: number;
  offset_ratio: number;
}

export interface EpubReadingPosition {
  kind: 'epub';
  spine_ref: string;
  anchor: string;
}

export type ReadingPosition = PdfReadingPosition | EpubReadingPosition;

export interface ProgressState {
  book_id: string;
  current_position: ReadingPosition | null;
  current_progress: number;
  furthest_progress: number;
  is_completed: boolean;
  completed_at: string | null;
  version: number;
  last_read_at: string | null;
  updated_at: string | null;
}

export type ReaderHistoryEntry =
  | { kind: 'pdf'; pageIndex: number }
  | {
      kind: 'epub';
      resourceId: string;
      fragment?: string | null;
      anchor?: string | null;
    };

export interface ReaderPreferences {
  theme: ReaderTheme;
  pdfMode: ReadingMode;
  pdfSpread: SpreadMode;
  pdfZoomMode: PdfZoomMode;
  pdfZoomScale: number;
  pdfRotation: PageRotation;
  epubMode: ReadingMode;
  epubSpread: SpreadMode;
  epubFontFamily: EpubFontFamily;
  epubFontSize: number;
  epubLineHeight: number;
  epubMargin: number;
  epubTextAlign: EpubTextAlign;
  lastHighlightColor: HighlightColor;
}

export interface ReaderMetrics {
  bytesTransferred: number;
  pageCount: number;
  hasTextLayer: boolean | null;
  firstPageRenderedMs: number | null;
}

export interface ReaderLocationPreview {
  pageIndex: number;
  spineIndex?: number;
  label: string;
  progressPercent: number;
  chapterTitle?: string | null;
}

export interface ReaderAdapterHandle {
  goToPage: (pageIndex: number) => void;
  navigateToTarget?: (target: {
    pageIndex?: number | null;
    offsetRatio?: number | null;
    spineRef?: string | null;
    resourceId?: string | null;
    fragment?: string | null;
    anchor?: string | null;
  }) => void;
  next: () => void;
  prev: () => void;
  previewAtPercent: (percent: number) => ReaderLocationPreview;
  commitPercent: (percent: number) => void;
  destroy: () => void;
}

export interface SearchBookHit {
  position: number;
  source_reference: string | null;
  resource_id: string | null;
  snippet: string;
}

export interface SearchBookResponse {
  items: SearchBookHit[];
  next_cursor: string | null;
}

export interface ActiveSearchTarget {
  query: string;
  position: number;
  sourceReference: string | null;
  resourceId: string | null;
  occurrenceIndex: number;
}

export interface SearchResolutionReport {
  count: number;
  resolved: boolean;
}

export interface ActivitySessionItem {
  id: string;
  book_id: string;
  device: string | null;
  started_at: string;
  ended_at: string | null;
  last_heartbeat_at: string;
  start_position: ReadingPosition;
  end_position: ReadingPosition | null;
  active_duration_seconds: number;
  closed: boolean;
}
