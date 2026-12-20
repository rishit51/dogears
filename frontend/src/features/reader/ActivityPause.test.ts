import type { ActivitySessionItem } from './readerTypes';
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import * as api from './readerApi';
import { useReadingActivity } from './useReadingActivity';

it('rearms the inactivity timer after an iframe-only location change', async () => {
  vi.useFakeTimers();
  const start = vi.spyOn(api, 'startReadingActivity').mockResolvedValue(
    { id: 'session' } as ActivitySessionItem,
  );
  const update = vi.spyOn(api, 'updateReadingActivity').mockResolvedValue(
    { id: 'session' } as ActivitySessionItem,
  );
  const hook = renderHook((anchor: string) => useReadingActivity({
    bookId: 'book', analyticsEnabled: true, canOpenContent: true,
    location: { kind: 'epub', spineRef: 'chapter', anchor, spineIndex: 0,
      pageIndex: 0, pageCount: 2, label: 'Chapter', progressPercent: 0 },
  }), { initialProps: 'one' });
  try {
    await act(() => vi.advanceTimersByTimeAsync(330000));
    expect(start).toHaveBeenCalledOnce();
    const firstPause = update.mock.calls.length;
    hook.rerender('two');
    await act(() => vi.advanceTimersByTimeAsync(330000));
    expect(update.mock.calls.length).toBeGreaterThan(firstPause);
    const secondPause = update.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(60000));
    expect(update.mock.calls.length).toBe(secondPause);
  } finally {
    hook.unmount();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
