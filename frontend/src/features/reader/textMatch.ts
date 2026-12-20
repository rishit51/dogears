export interface TextOccurrenceSpan {
  startOffset: number;
  endOffset: number;
}

/**
 * Normalize a search query cleanly (matching backend normalize_search_query):
 * strips soft hyphens (\u00ad) and collapses whitespace without altering words.
 */
export function normalizeClientSearchQuery(raw: string): string {
  return raw
    .replace(/\u00ad/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Find all case-insensitive occurrences of `rawQuery` inside `rawText`, accounting
 * for collapsed whitespace, soft hyphens (\u00ad), and wrapped line-break hyphens
 * while returning exact character `[startOffset, endOffset)` indices in `rawText`.
 * Returns `[]` cleanly when the exact phrase does not resolve (never guesses unrelated text).
 */
export function findNormalizedTextOccurrences(
  rawText: string,
  rawQuery: string,
): TextOccurrenceSpan[] {
  const normalizedQuery = normalizeClientSearchQuery(rawQuery).toLowerCase();
  if (!normalizedQuery || !rawText) {
    return [];
  }

  let normChars = '';
  const origStartIdx: number[] = [];
  const origEndIdx: number[] = [];
  let pendingSpace = false;

  for (let i = 0; i < rawText.length; i += 1) {
    const ch = rawText[i];

    // Strip soft hyphens completely
    if (ch === '\u00ad') {
      continue;
    }

    // Join word-wrap hyphens across line breaks: ([A-Za-z0-9])-[ \t]*[\r\n]+[ \t]*([A-Za-z0-9])
    if (
      ch === '-' &&
      i > 0 &&
      /[A-Za-z0-9]/.test(rawText[i - 1])
    ) {
      let j = i + 1;
      while (j < rawText.length && (rawText[j] === ' ' || rawText[j] === '\t')) {
        j += 1;
      }
      let sawNewline = false;
      while (j < rawText.length && (rawText[j] === '\r' || rawText[j] === '\n')) {
        sawNewline = true;
        j += 1;
      }
      while (j < rawText.length && (rawText[j] === ' ' || rawText[j] === '\t')) {
        j += 1;
      }
      if (sawNewline && j < rawText.length && /[A-Za-z0-9]/.test(rawText[j])) {
        // Skip hyphen and break whitespace cleanly so adjacent tokens join without space
        i = j - 1;
        pendingSpace = false;
        continue;
      }
    }

    if (/\s/.test(ch)) {
      if (normChars.length > 0) {
        pendingSpace = true;
      }
      continue;
    }

    if (pendingSpace) {
      normChars += ' ';
      origStartIdx.push(i);
      origEndIdx.push(i);
      pendingSpace = false;
    }

    const lower = ch.toLowerCase();
    for (let k = 0; k < lower.length; k += 1) {
      normChars += lower[k];
      origStartIdx.push(i);
      origEndIdx.push(i + 1);
    }
  }

  if (!normChars) {
    return [];
  }

  const matches: TextOccurrenceSpan[] = [];
  let searchFrom = 0;
  while (searchFrom <= normChars.length - normalizedQuery.length) {
    const foundAt = normChars.indexOf(normalizedQuery, searchFrom);
    if (foundAt < 0) {
      break;
    }
    const endNorm = foundAt + normalizedQuery.length - 1;
    const rawStart = origStartIdx[foundAt];
    const rawEnd = origEndIdx[endNorm];
    if (
      typeof rawStart === 'number' &&
      typeof rawEnd === 'number' &&
      rawEnd > rawStart
    ) {
      matches.push({ startOffset: rawStart, endOffset: rawEnd });
    }
    searchFrom = foundAt + normalizedQuery.length;
  }

  return matches;
}

/** Build a live DOM Range covering plain-text `[startOffset, endOffset)` inside `root`. */
export function createRangeFromTextOffsets(
  doc: Document,
  root: Element,
  startOffset: number,
  endOffset: number,
): Range | null {
  if (endOffset <= startOffset) {
    return null;
  }
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let cursor = 0;
  let startNode: Node | null = null;
  let startNodeOffset = 0;
  let endNode: Node | null = null;
  let endNodeOffset = 0;

  let current = walker.nextNode();
  while (current) {
    const len = (current.textContent ?? '').length;
    const nodeEnd = cursor + len;
    if (!startNode && nodeEnd > startOffset) {
      startNode = current;
      startNodeOffset = Math.max(0, startOffset - cursor);
    }
    if (!endNode && nodeEnd >= endOffset && endOffset > cursor) {
      endNode = current;
      endNodeOffset = Math.min(len, endOffset - cursor);
      break;
    }
    cursor = nodeEnd;
    current = walker.nextNode();
  }

  if (!startNode || !endNode) {
    return null;
  }
  try {
    const range = doc.createRange();
    range.setStart(startNode, startNodeOffset);
    range.setEnd(endNode, endNodeOffset);
    return range;
  } catch {
    return null;
  }
}
