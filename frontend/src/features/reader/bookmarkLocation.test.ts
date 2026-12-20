import { expect, it } from 'vitest';
import type { BookmarkItem, ReaderLocation } from './readerTypes';
import { doesBookmarkMatchLocation } from './useAnnotations';

it('matches an EPUB resource ID to its canonical chapter path only at the same anchor', () => {
  const location: ReaderLocation = {
    kind: 'epub', spineRef: 'Text/ch1.xhtml', resourceId: 'opaque-id',
    anchor: 'v1:opaque-id:#p3:12:0.400000', spineIndex: 0, pageIndex: 1,
    pageCount: 4, progressPercent: 40, label: 'Chapter one',
  };
  const bookmark: BookmarkItem = {
    id: 'mark', book_id: 'book', name: null, created_at: '', updated_at: '',
    position: {
      kind: 'epub', spine_ref: 'Text/ch1.xhtml',
      anchor: 'v1:Text/ch1.xhtml:#p3:12:0.400000',
    },
  };
  expect(doesBookmarkMatchLocation(bookmark, location)).toBe(true);
  expect(doesBookmarkMatchLocation(bookmark, { ...location, pageCount: 8 })).toBe(true);
  expect(doesBookmarkMatchLocation(bookmark, {
    ...location, anchor: 'v1:opaque-id:#p4:14:0.500000',
  })).toBe(false);
});
