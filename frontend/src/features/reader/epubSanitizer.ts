import { sanitizeExternalUrl } from './externalLinks';
import type { HighlightItem } from './readerTypes';
import { findNormalizedTextOccurrences } from './textMatch';

export const EPUB_CLIENT_CSP =
  "default-src 'none'; " +
  "style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; " +
  "font-src 'self' data:; " +
  "media-src 'none'; " +
  "script-src 'none'; " +
  "object-src 'none'; " +
  "frame-src 'none'; " +
  "child-src 'none'; " +
  "connect-src 'none'; " +
  "base-uri 'none'; " +
  "form-action 'none'";

const DANGEROUS_ELEMENTS = new Set([
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'base',
  'portal',
  'audio',
  'video',
  'source',
  'track',
  'noscript',
]);

const SAFE_DATA_URI_RE =
  /^data:(image\/(?:png|jpe?g|gif|webp|avif)|font\/(?:woff2?|ttf|otf));base64,[A-Za-z0-9+/=\s]+$/i;
const CSS_UNSAFE_RE = /(?:expression\s*\(|-moz-binding\s*:|behavior\s*:)/gi;
const CSS_URL_RE = /url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi;
const CSS_IMPORT_RE =
  /@import\s+(?:url\(\s*(['"]?)([^)'"]+)\1\s*\)|(['"])([^'"]+)\3)([^;]*);/gi;

export interface EpubStructuralAnchor {
  resourceId: string;
  elementId: string | null;
  elementPath: string;
  textOffset: number;
  textRatio: number;
}

function isAllowedResourceUri(uri: string, bookId: string): boolean {
  const trimmed = uri.trim();
  if (!trimmed) {
    return false;
  }
  if (trimmed.startsWith('#') || SAFE_DATA_URI_RE.test(trimmed)) {
    return true;
  }
  const expectedPrefix = `/api/v1/books/${encodeURIComponent(bookId)}/resources/`;
  const rawPrefix = `/api/v1/books/${bookId}/resources/`;
  return (
    trimmed.startsWith(expectedPrefix) || trimmed.startsWith(rawPrefix)
  );
}

export function extractInternalResourceTarget(
  rawHref: string,
  bookId: string,
): { resourceId: string; fragment: string | null } | null {
  const trimmed = rawHref.trim();
  if (!trimmed) {
    return null;
  }
  const [pathPart, hashPart] = trimmed.split('#', 2);
  const fragment = hashPart?.trim() || null;

  const prefixes = [
    `/api/v1/books/${encodeURIComponent(bookId)}/resources/`,
    `/api/v1/books/${bookId}/resources/`,
  ];
  for (const prefix of prefixes) {
    if (pathPart.startsWith(prefix)) {
      const rest = pathPart.slice(prefix.length).split('?', 1)[0];
      if (/^[0-9a-f]{32}$/i.test(rest)) {
        return { resourceId: rest.toLowerCase(), fragment };
      }
    }
  }
  return null;
}

export function sanitizeInlineCss(cssText: string, bookId: string): string {
  return cssText
    .replace(CSS_UNSAFE_RE, 'invalid(')
    .replace(CSS_IMPORT_RE, (full, _q1, urlA, _q2, urlB) => {
      const target = (urlA || urlB || '').trim();
      return isAllowedResourceUri(target, bookId) ? full : '';
    })
    .replace(CSS_URL_RE, (full, _q, rawUrl) => {
      const target = String(rawUrl ?? '').trim();
      if (!target || isAllowedResourceUri(target, bookId)) {
        return full;
      }
      return 'none';
    });
}

/**
 * Defense-in-depth client-side XHTML/HTML sanitizer ensuring no script execution
 * or remote subresource loads can occur inside the sandboxed EPUB iframe.
 */
export function sanitizeEpubHtml(
  rawHtml: string,
  bookId: string,
): {
  title: string;
  bodyHtml: string;
  headStyles: string[];
  headLinks: string[];
} {
  const parser = new DOMParser();
  let doc = parser.parseFromString(rawHtml, 'text/html');
  if (!doc.body || (!doc.body.innerHTML && rawHtml.includes('<body'))) {
    const xmlDoc = parser.parseFromString(rawHtml, 'application/xhtml+xml');
    if (xmlDoc.documentElement && xmlDoc.documentElement.nodeName !== 'parsererror') {
      doc = xmlDoc;
    }
  }

  const root = doc.documentElement;
  if (!root) {
    return { title: '', bodyHtml: '', headStyles: [], headLinks: [] };
  }

  // Remove dangerous elements
  for (const el of Array.from(root.querySelectorAll('*'))) {
    const tag = el.tagName.toLowerCase();
    if (DANGEROUS_ELEMENTS.has(tag)) {
      el.remove();
      continue;
    }
    if (tag === 'meta') {
      const httpEquiv = (el.getAttribute('http-equiv') ?? '').trim().toLowerCase();
      if (
        httpEquiv === 'refresh' ||
        httpEquiv === 'content-security-policy' ||
        httpEquiv === 'set-cookie'
      ) {
        el.remove();
        continue;
      }
    }

    // Strip event handlers & unsafe attributes
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (
        name.startsWith('on') ||
        name === 'srcdoc' ||
        name === 'formaction' ||
        name === 'ping'
      ) {
        el.removeAttribute(attr.name);
      }
    }

    if (el.hasAttribute('style')) {
      const styleVal = el.getAttribute('style') ?? '';
      el.setAttribute('style', sanitizeInlineCss(styleVal, bookId));
    }

    if (tag === 'style') {
      el.textContent = sanitizeInlineCss(el.textContent ?? '', bookId);
      continue;
    }

    if (tag === 'link') {
      const rel = (el.getAttribute('rel') ?? '').toLowerCase();
      const href = el.getAttribute('href') ?? '';
      if (!rel.split(/\s+/).includes('stylesheet') || !isAllowedResourceUri(href, bookId)) {
        el.remove();
      }
      continue;
    }

    if (tag === 'a' || tag === 'area') {
      const href = el.getAttribute('href');
      if (href !== null) {
        const trimmed = href.trim();
        if (trimmed.startsWith('#')) {
          // Fragment-only link within current spine item
        } else {
          const internal = extractInternalResourceTarget(trimmed, bookId);
          if (internal) {
            el.setAttribute('data-dogear-resource-id', internal.resourceId);
            if (internal.fragment) {
              el.setAttribute('data-dogear-fragment', internal.fragment);
            }
          } else {
            const safeExt = sanitizeExternalUrl(trimmed);
            if (safeExt) {
              el.setAttribute('href', safeExt);
              el.setAttribute('target', '_blank');
              el.setAttribute('rel', 'noopener noreferrer nofollow');
              el.setAttribute('data-dogear-external', 'true');
            } else {
              el.removeAttribute('href');
            }
          }
        }
      }
      continue;
    }

    for (const attrName of ['src', 'poster', 'data', 'xlink:href']) {
      const val = el.getAttribute(attrName);
      if (val !== null && !isAllowedResourceUri(val, bookId)) {
        el.removeAttribute(attrName);
      }
    }

    const srcset = el.getAttribute('srcset');
    if (srcset !== null) {
      const filtered = srcset
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .filter((candidate) => {
          const urlPart = candidate.split(/\s+/)[0] ?? '';
          return isAllowedResourceUri(urlPart, bookId);
        });
      if (filtered.length > 0) {
        el.setAttribute('srcset', filtered.join(', '));
      } else {
        el.removeAttribute('srcset');
      }
    }

    if (tag !== 'a' && tag !== 'area' && el.hasAttribute('href')) {
      const href = el.getAttribute('href') ?? '';
      if (!isAllowedResourceUri(href, bookId)) {
        el.removeAttribute('href');
      }
    }
  }

  const head = doc.querySelector('head');
  const body = doc.querySelector('body') ?? root;
  const title = doc.querySelector('title')?.textContent?.trim() ?? '';

  const headStyles = head
    ? Array.from(head.querySelectorAll('style')).map((s) => s.outerHTML)
    : [];
  const headLinks = head
    ? Array.from(head.querySelectorAll('link[rel~="stylesheet"]')).map(
        (l) => l.outerHTML,
      )
    : [];

  return {
    title,
    bodyHtml: body.innerHTML,
    headStyles,
    headLinks,
  };
}

export function serializeEpubAnchor(anchor: EpubStructuralAnchor): string {
  const targetPart = anchor.elementId
    ? `#${encodeURIComponent(anchor.elementId)}`
    : `@${anchor.elementPath}`;
  return `v1:${anchor.resourceId}:${targetPart}:${anchor.textOffset}:${anchor.textRatio.toFixed(6)}`;
}

export function parseEpubAnchor(raw: string | null | undefined): EpubStructuralAnchor | null {
  if (!raw || !raw.startsWith('v1:')) {
    return null;
  }
  const parts = raw.split(':');
  if (parts.length < 5) {
    return null;
  }
  const resourceId = parts[1];
  const targetPart = parts[2];
  const textOffset = Number(parts[3]);
  const textRatio = Number(parts[4]);
  if (
    !resourceId ||
    !Number.isFinite(textOffset) ||
    !Number.isFinite(textRatio)
  ) {
    return null;
  }

  let elementId: string | null = null;
  let elementPath = '0';
  if (targetPart.startsWith('#')) {
    elementId = decodeURIComponent(targetPart.slice(1)) || null;
  } else if (targetPart.startsWith('@')) {
    elementPath = targetPart.slice(1) || '0';
  }

  return {
    resourceId,
    elementId,
    elementPath,
    textOffset: Math.max(0, Math.round(textOffset)),
    textRatio: Math.max(0, Math.min(1, textRatio)),
  };
}

export function computeElementPath(root: Element, target: Element): string {
  const indices: number[] = [];
  let cursor: Element | null = target;
  while (cursor && cursor !== root) {
    const parent: Element | null = cursor.parentElement;
    if (!parent) {
      break;
    }
    const idx = Array.prototype.indexOf.call(parent.children, cursor);
    indices.unshift(Math.max(0, idx));
    cursor = parent;
  }
  return indices.length > 0 ? indices.join('.') : '0';
}

function getElementByPath(root: Element, elementPath: string): Element | null {
  if (!elementPath) {
    return null;
  }
  const parts = elementPath
    .split('.')
    .map((part) => Number(part))
    .filter((n) => Number.isInteger(n) && n >= 0);
  let cursor: Element = root;
  for (const idx of parts) {
    const child = cursor.children.item(idx);
    if (!child) {
      return null;
    }
    cursor = child;
  }
  return cursor;
}

export function getCandidateBlocks(body: Element): Element[] {
  const blocks = Array.from(
    body.querySelectorAll(
      'h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, figure, figcaption, dt, dd, tr',
    ),
  ).filter((el) => (el.textContent ?? '').trim().length > 0);
  if (blocks.length > 0) {
    return blocks;
  }
  return Array.from(body.children);
}

export function computeTextOffsetInRoot(
  root: Element,
  target: Element,
): { offset: number; total: number } {
  const total = (root.textContent ?? '').length;
  const blocks = getCandidateBlocks(root);
  let offset = 0;
  for (const block of blocks) {
    if (block === target || block.contains(target)) {
      return { offset, total };
    }
    offset += (block.textContent ?? '').length;
  }
  return { offset: 0, total };
}

export function buildAnchorForElement(
  body: Element,
  resourceId: string,
  target: Element | null,
): EpubStructuralAnchor {
  if (!target) {
    return {
      resourceId,
      elementId: null,
      elementPath: '0',
      textOffset: 0,
      textRatio: 0,
    };
  }
  const elementId = target.getAttribute('id')?.trim() || null;
  const elementPath = computeElementPath(body, target);
  const { offset, total } = computeTextOffsetInRoot(body, target);
  const textRatio = total > 0 ? Math.min(1, Math.max(0, offset / total)) : 0;
  return {
    resourceId,
    elementId,
    elementPath,
    textOffset: offset,
    textRatio,
  };
}

export function resolveEpubAnchorTarget(
  doc: Document,
  anchor: EpubStructuralAnchor,
): Element | null {
  const body = doc.body;
  if (!body) {
    return null;
  }
  if (anchor.elementId) {
    const byId = doc.getElementById(anchor.elementId);
    if (byId && body.contains(byId)) {
      return byId;
    }
  }
  const byPath = getElementByPath(body, anchor.elementPath);
  if (byPath && byPath !== body) {
    return byPath;
  }
  const blocks = getCandidateBlocks(body);
  if (blocks.length === 0) {
    return null;
  }
  const totalChars = blocks.reduce(
    (sum, el) => sum + (el.textContent ?? '').length,
    0,
  );
  const desiredOffset =
    anchor.textOffset > 0
      ? anchor.textOffset
      : Math.round(anchor.textRatio * totalChars);

  let running = 0;
  for (const block of blocks) {
    const len = (block.textContent ?? '').length;
    if (running + len >= desiredOffset) {
      return block;
    }
    running += len;
  }
  return blocks[blocks.length - 1] ?? null;
}

/**
 * Compute plain-text character offset inside `root` for any DOM boundary `(node, offset)`.
 * Matches backend spine plain-text (`body.textContent`) character indexing cleanly.
 */
export function getBodyTextOffset(
  root: Element,
  targetNode: Node,
  offsetInNode: number,
): number {
  const doc = root.ownerDocument;
  if (!doc || !root.contains(targetNode)) {
    return 0;
  }

  const resolvedNode: Node = targetNode;
  let resolvedOffset = offsetInNode;
  if (targetNode.nodeType !== Node.TEXT_NODE) {
    const children = targetNode.childNodes;
    if (offsetInNode <= 0) {
      resolvedOffset = 0;
    } else if (offsetInNode >= children.length) {
      const text = targetNode.textContent ?? '';
      // Walk to start of targetNode and add entire subtree text length
      resolvedOffset = text.length;
    } else {
      let accBefore = 0;
      for (let i = 0; i < offsetInNode; i += 1) {
        accBefore += (children[i]?.textContent ?? '').length;
      }
      resolvedOffset = accBefore;
    }
    const firstWalker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let total = 0;
    let current = firstWalker.nextNode();
    while (current) {
      if (targetNode.contains(current)) {
        return total + resolvedOffset;
      }
      total += (current.textContent ?? '').length;
      current = firstWalker.nextNode();
    }
    return total;
  }

  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let total = 0;
  let current = walker.nextNode();
  while (current) {
    const text = current.textContent ?? '';
    if (current === resolvedNode) {
      return total + Math.max(0, Math.min(resolvedOffset, text.length));
    }
    total += text.length;
    current = walker.nextNode();
  }
  return total;
}

export function findNearestBlockInRoot(
  node: Node | null,
  root: Element,
): Element | null {
  let cursor: Node | null = node;
  while (cursor && cursor !== root) {
    if (cursor instanceof Element) {
      const tag = cursor.tagName.toLowerCase();
      if (
        /^(h[1-6]|p|li|blockquote|pre|figure|figcaption|dt|dd|tr|div|section)$/.test(
          tag,
        )
      ) {
        return cursor;
      }
    }
    cursor = cursor.parentNode;
  }
  return cursor instanceof Element ? cursor : null;
}

export function buildEpubAnchorAtOffset(
  root: Element,
  spineRef: string,
  element: Element | null,
  textOffset: number,
): string {
  const total = (root.textContent ?? '').length;
  const clampedOffset = Math.max(0, Math.round(textOffset));
  const ratio =
    total > 0 ? Math.max(0, Math.min(1, clampedOffset / total)) : 0;
  const elementId = element?.getAttribute('id')?.trim() || null;
  const elementPath = element ? computeElementPath(root, element) : '0';
  return serializeEpubAnchor({
    resourceId: spineRef,
    elementId,
    elementPath,
    textOffset: clampedOffset,
    textRatio: ratio,
  });
}

export function extractSurroundingContext(
  fullText: string,
  startOffset: number,
  endOffset: number,
  maxLen = 96,
): { prefix_context: string; suffix_context: string } {
  const prefixStart = Math.max(0, startOffset - maxLen);
  const suffixEnd = Math.min(fullText.length, endOffset + maxLen);
  return {
    prefix_context: fullText.slice(prefixStart, startOffset),
    suffix_context: fullText.slice(endOffset, suffixEnd),
  };
}

export function unwrapEpubHighlights(root: Element): void {
  const marks = Array.from(
    root.querySelectorAll('mark[data-dogear-highlight-id]'),
  );
  if (marks.length === 0) {
    return;
  }
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) {
      continue;
    }
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
    parent.normalize();
  }
}

export function applyEpubHighlightsToRoot(
  doc: Document,
  root: Element,
  spineRefsForCurrentItem: string[],
  spinePositions: Map<string, number>,
  currentSpinePosition: number,
  highlights: HighlightItem[],
  activeHighlightId?: string | null,
): void {
  unwrapEpubHighlights(root);
  const fullText = root.textContent ?? '';
  if (!fullText || highlights.length === 0) {
    return;
  }

  const refSet = new Set(spineRefsForCurrentItem);

  const ranges: Array<{
    start: number;
    end: number;
    highlight: HighlightItem;
  }> = [];

  for (const item of highlights) {
    if (item.anchor.kind !== 'epub') {
      continue;
    }
    const anchor = item.anchor;
    const startIdx = spinePositions.get(anchor.start_spine_ref);
    const endIdx = spinePositions.get(anchor.end_spine_ref);
    const matchesDirect =
      refSet.has(anchor.start_spine_ref) || refSet.has(anchor.end_spine_ref);

    if (!matchesDirect) {
      if (
        startIdx === undefined ||
        endIdx === undefined ||
        currentSpinePosition < startIdx ||
        currentSpinePosition > endIdx
      ) {
        continue;
      }
    }

    const startsHere = refSet.has(anchor.start_spine_ref);
    const endsHere = refSet.has(anchor.end_spine_ref);
    let localStart = startsHere ? anchor.start_offset : 0;
    let localEnd = endsHere ? anchor.end_offset : fullText.length;

    localStart = Math.max(0, Math.min(fullText.length, localStart));
    localEnd = Math.max(localStart, Math.min(fullText.length, localEnd));

    // Context fallback when offsets shifted or single-spine snippet mismatch
    if (startsHere && endsHere) {
      const slice = fullText.slice(localStart, localEnd);
      if (
        item.selected_text &&
        slice.trim() !== item.selected_text.trim()
      ) {
        const needle = `${anchor.prefix_context ?? ''}${item.selected_text}${anchor.suffix_context ?? ''}`;
        const withCtx = needle ? fullText.indexOf(needle) : -1;
        if (withCtx >= 0) {
          localStart = withCtx + (anchor.prefix_context?.length ?? 0);
          localEnd = localStart + item.selected_text.length;
        } else {
          const directIdx = fullText.indexOf(item.selected_text);
          if (directIdx >= 0) {
            localStart = directIdx;
            localEnd = directIdx + item.selected_text.length;
          }
        }
      }
    }

    if (localEnd > localStart) {
      ranges.push({ start: localStart, end: localEnd, highlight: item });
    }
  }

  // Wrap back-to-front or non-overlapping left-to-right safely
  ranges.sort((a, b) => a.start - b.start);

  for (const { start, end, highlight } of ranges) {
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let cursorOffset = 0;
    const segments: Array<{ node: Text; from: number; to: number }> = [];
    let current = walker.nextNode();
    while (current) {
      const textNode = current as Text;
      const len = textNode.data.length;
      const nodeStart = cursorOffset;
      const nodeEnd = cursorOffset + len;
      if (nodeEnd > start && nodeStart < end && len > 0) {
        segments.push({
          node: textNode,
          from: Math.max(0, start - nodeStart),
          to: Math.min(len, end - nodeStart),
        });
      }
      cursorOffset = nodeEnd;
      if (cursorOffset >= end) {
        break;
      }
      current = walker.nextNode();
    }

    for (const seg of segments) {
      let target = seg.node;
      if (seg.from > 0) {
        target = target.splitText(seg.from);
      }
      const sliceLen = seg.to - seg.from;
      if (sliceLen < target.data.length) {
        target.splitText(sliceLen);
      }
      const mark = doc.createElement('mark');
      mark.className = `dogear-epub-highlight dogear-epub-highlight--${highlight.color}${
        highlight.id === activeHighlightId ? ' dogear-epub-highlight--active' : ''
      }`;
      mark.setAttribute('data-dogear-highlight-id', highlight.id);
      mark.setAttribute('tabindex', '0');
      mark.setAttribute('role', 'button');
      mark.setAttribute(
        'aria-label',
        `Highlight (${highlight.color}): ${highlight.selected_text.slice(0, 60)}`,
      );
      target.parentNode?.insertBefore(mark, target);
      mark.appendChild(target);
    }
  }
}

export function unwrapEpubSearchMarks(root: Element): void {
  const marks = Array.from(
    root.querySelectorAll('mark[data-dogear-search-match]'),
  );
  if (marks.length === 0) {
    return;
  }
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) {
      continue;
    }
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
    parent.normalize();
  }
}

/**
 * Resolve exact occurrences of `query` inside sanitized EPUB plain text and mark them
 * with `<mark data-dogear-search-match="true">`. Never highlights unrelated text if
 * exact occurrence resolution fails.
 */
export function applyEpubSearchMatchesToRoot(
  doc: Document,
  root: Element,
  query: string,
  activeOccurrenceIndex: number,
): { count: number; resolved: boolean; activeElement: Element | null } {
  unwrapEpubSearchMarks(root);
  const fullText = root.textContent ?? '';
  if (!fullText || !query.trim()) {
    return { count: 0, resolved: false, activeElement: null };
  }

  const spans = findNormalizedTextOccurrences(fullText, query);
  if (spans.length === 0) {
    return { count: 0, resolved: false, activeElement: null };
  }

  const clampedActive = Math.max(
    0,
    Math.min(spans.length - 1, activeOccurrenceIndex),
  );
  let activeElement: Element | null = null;

  for (let sIdx = 0; sIdx < spans.length; sIdx += 1) {
    const { startOffset: start, endOffset: end } = spans[sIdx];
    const isActive = sIdx === clampedActive;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let cursorOffset = 0;
    const segments: Array<{ node: Text; from: number; to: number }> = [];
    let current = walker.nextNode();
    while (current) {
      const textNode = current as Text;
      const len = textNode.data.length;
      const nodeStart = cursorOffset;
      const nodeEnd = cursorOffset + len;
      if (nodeEnd > start && nodeStart < end && len > 0) {
        segments.push({
          node: textNode,
          from: Math.max(0, start - nodeStart),
          to: Math.min(len, end - nodeStart),
        });
      }
      cursorOffset = nodeEnd;
      if (cursorOffset >= end) {
        break;
      }
      current = walker.nextNode();
    }

    for (const seg of segments) {
      let target = seg.node;
      if (seg.from > 0) {
        target = target.splitText(seg.from);
      }
      const sliceLen = seg.to - seg.from;
      if (sliceLen < target.data.length) {
        target.splitText(sliceLen);
      }
      const mark = doc.createElement('mark');
      mark.className = `dogear-epub-search-match${
        isActive ? ' dogear-epub-search-match--active' : ''
      }`;
      mark.setAttribute('data-dogear-search-match', 'true');
      mark.setAttribute('data-dogear-search-active', isActive ? 'true' : 'false');
      target.parentNode?.insertBefore(mark, target);
      mark.appendChild(target);
      if (isActive && !activeElement) {
        activeElement = mark;
      }
    }
  }

  return { count: spans.length, resolved: true, activeElement };
}
