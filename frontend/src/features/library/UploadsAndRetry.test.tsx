import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { clearCsrfToken } from '../../lib/http';

const USER = {
  id: 'user-1',
  email: 'reader@example.com',
  display_name: 'Rishit',
  analytics_enabled: true,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface MockXhrInstance {
  method: string;
  url: string;
  withCredentials: boolean;
  headers: Record<string, string>;
  body: FormData | null;
  aborted: boolean;
  status: number;
  responseText: string;
  upload: {
    onprogress: ((event: ProgressEvent) => void) | null;
  };
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  open: (method: string, url: string) => void;
  setRequestHeader: (name: string, value: string) => void;
  getResponseHeader: (name: string) => string | null;
  send: (body: FormData) => void;
  abort: () => void;
  emitProgress: (loaded: number, total: number) => void;
  respond: (status: number, body: unknown) => void;
}

function installMockXhr(): MockXhrInstance[] {
  const instances: MockXhrInstance[] = [];

  class MockXMLHttpRequest implements MockXhrInstance {
    method = '';
    url = '';
    withCredentials = false;
    headers: Record<string, string> = {};
    body: FormData | null = null;
    aborted = false;
    status = 0;
    responseText = '';
    upload: { onprogress: ((event: ProgressEvent) => void) | null } = {
      onprogress: null,
    };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;

    constructor() {
      instances.push(this);
    }

    open(method: string, url: string) {
      this.method = method;
      this.url = url;
    }

    setRequestHeader(name: string, value: string) {
      this.headers[name] = value;
    }

    getResponseHeader() {
      return null;
    }

    send(body: FormData) {
      this.body = body;
    }

    abort() {
      if (this.aborted) {
        return;
      }
      this.aborted = true;
      this.onabort?.();
    }

    emitProgress(loaded: number, total: number) {
      this.upload.onprogress?.({
        lengthComputable: true,
        loaded,
        total,
      } as ProgressEvent);
    }

    respond(status: number, body: unknown) {
      this.status = status;
      this.responseText =
        typeof body === 'string' ? body : JSON.stringify(body);
      this.onload?.();
    }
  }

  vi.stubGlobal('XMLHttpRequest', MockXMLHttpRequest);
  return instances;
}

describe('M4 Uploads, Duplicates, Cancellation, Cover Upload, and Processing Retry', () => {
  afterEach(() => {
    clearCsrfToken();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('validates invalid file types client-side, tracks XHR progress, and handles cancellation', async () => {
    const user = userEvent.setup({ applyAccept: false });
    window.history.replaceState(null, '', '/library');
    const xhrs = installMockXhr();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-upload' });
      }
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === '/api/v1/folders') {
        return jsonResponse({
          items: [
            {
              id: 'f-inbox',
              parent_id: null,
              name: 'Inbox',
              created_at: '2026-12-10T10:00:00Z',
              updated_at: '2026-12-10T10:00:00Z',
            },
          ],
          next_cursor: null,
        });
      }
      if (url.pathname === '/api/v1/books') {
        return jsonResponse({ items: [], next_cursor: null });
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 500);
    });

    render(<App />);

    // Enter Inbox folder so uploads target f-inbox
    await user.click(await screen.findByRole('button', { name: /^inbox$/i }));
    await user.click(screen.getByRole('button', { name: /upload book/i }));

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Destination: Inbox');

    // 1. Unsupported extension rejected client-side
    const badFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    await user.upload(
      within(dialog).getByLabelText(/choose a pdf or epub file/i),
      badFile,
    );
    expect(
      await within(dialog).findByText(/choose a pdf or epub file\./i),
    ).toBeInTheDocument();
    expect(xhrs).toHaveLength(0);

    // 2. Choose another file -> valid PDF -> progress + cancel
    await user.click(
      within(dialog).getByRole('button', { name: /choose another file/i }),
    );
    const validPdf = new File(['%PDF-1.7'], 'book.pdf', {
      type: 'application/pdf',
    });
    await user.upload(
      within(dialog).getByLabelText(/choose a pdf or epub file/i),
      validPdf,
    );

    await waitFor(() => {
      expect(xhrs).toHaveLength(1);
    });
    expect(xhrs[0].url).toBe('/api/v1/uploads');
    expect(xhrs[0].headers['X-CSRF-Token']).toBe('csrf-upload');
    expect(xhrs[0].body?.get('folder_id')).toBe('f-inbox');

    act(() => {
      xhrs[0].emitProgress(60, 100);
    });
    expect(await within(dialog).findByText('60%')).toBeInTheDocument();

    // Cancel active transfer
    await user.click(
      within(dialog).getByRole('button', { name: /cancel upload/i }),
    );
    expect(xhrs[0].aborted).toBe(true);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('handles 409 duplicate staging (Upload anyway, Cancel, Open existing) and server rejections', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/library');
    const xhrs = installMockXhr();

    let books = [
      {
        id: 'b-existing',
        folder_id: null,
        title: 'Existing Book',
        original_filename: 'existing.epub',
        author: 'Original Author',
        format: 'EPUB',
        has_cover: false,
        processing_status: 'READY',
        current_progress: 0,
        furthest_progress: 0,
        last_read_at: null,
        created_at: '2026-12-18T09:00:00Z',
        updated_at: '2026-12-18T09:00:00Z',
      },
    ];

    const deletedStages: string[] = [];
    const confirmedStages: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = init?.method ?? 'GET';
      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-dup' });
      }
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === '/api/v1/folders') {
        return jsonResponse({ items: [], next_cursor: null });
      }
      if (url.pathname === '/api/v1/books') {
        return jsonResponse({ items: books, next_cursor: null });
      }
      if (url.pathname === '/api/v1/books/b-existing') {
        return jsonResponse(books[0]);
      }
      if (url.pathname === '/api/v1/uploads/stage-1/confirm' && method === 'POST') {
        confirmedStages.push('stage-1');
        books = [
          ...books,
          {
            id: 'b-copy',
            folder_id: null,
            title: 'existing.epub',
            original_filename: 'existing.epub',
            author: null as unknown as string,
            format: 'EPUB',
            has_cover: false,
            processing_status: 'PENDING',
            current_progress: 0,
            furthest_progress: 0,
            last_read_at: null,
            created_at: '2026-12-19T12:00:00Z',
            updated_at: '2026-12-19T12:00:00Z',
          },
        ];
        return jsonResponse(
          { book_id: 'b-copy', processing_status: 'PENDING' },
          202,
        );
      }
      if (url.pathname === '/api/v1/uploads/stage-2' && method === 'DELETE') {
        deletedStages.push('stage-2');
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/v1/uploads/stage-3' && method === 'DELETE') {
        deletedStages.push('stage-3');
        return new Response(null, { status: 204 });
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 500);
    });

    render(<App />);
    await screen.findByRole('button', {
      name: /existing book by original author/i,
    });

    // 1. Upload duplicate -> Upload anyway
    await user.click(screen.getByRole('button', { name: /upload book/i }));
    let dialog = screen.getByRole('dialog');
    await user.upload(
      within(dialog).getByLabelText(/choose a pdf or epub file/i),
      new File(['epub-bytes'], 'existing.epub', { type: 'application/epub+zip' }),
    );
    await waitFor(() => expect(xhrs).toHaveLength(1));

    act(() => {
      xhrs[0].respond(409, {
        error: {
          code: 'duplicate',
          message: 'Same checksum already exists in your library.',
        },
        existing_book_id: 'b-existing',
        upload_id: 'stage-1',
        expires_at: '2026-12-19T16:20:00Z',
      });
    });

    expect(
      await within(dialog).findByText(/same checksum already exists/i),
    ).toBeInTheDocument();
    await user.click(
      within(dialog).getByRole('button', { name: /upload anyway/i }),
    );

    await waitFor(() => {
      expect(confirmedStages).toEqual(['stage-1']);
    });
    expect(
      await screen.findByText(/uploaded "existing\.epub"\. processing in the background\./i),
    ).toBeInTheDocument();

    // 2. Upload duplicate -> Cancel calls DELETE /uploads/{id}
    await user.click(screen.getByRole('button', { name: /upload book/i }));
    dialog = screen.getByRole('dialog');
    await user.upload(
      within(dialog).getByLabelText(/choose a pdf or epub file/i),
      new File(['epub-bytes'], 'existing.epub', { type: 'application/epub+zip' }),
    );
    await waitFor(() => expect(xhrs).toHaveLength(2));

    act(() => {
      xhrs[1].respond(409, {
        existing_book_id: 'b-existing',
        upload_id: 'stage-2',
        expires_at: '2026-12-19T16:25:00Z',
      });
    });

    await user.click(
      await within(dialog).findByRole('button', { name: /^cancel$/i }),
    );
    await waitFor(() => {
      expect(deletedStages).toEqual(['stage-2']);
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // 3. Upload duplicate -> Open existing opens existing BookDetailsDialog
    await user.click(screen.getByRole('button', { name: /upload book/i }));
    dialog = screen.getByRole('dialog');
    await user.upload(
      within(dialog).getByLabelText(/choose a pdf or epub file/i),
      new File(['epub-bytes'], 'existing.epub', { type: 'application/epub+zip' }),
    );
    await waitFor(() => expect(xhrs).toHaveLength(3));

    act(() => {
      xhrs[2].respond(409, {
        existing_book_id: 'b-existing',
        upload_id: 'stage-3',
        expires_at: '2026-12-19T16:30:00Z',
      });
    });

    await user.click(
      await within(dialog).findByRole('button', { name: /open existing/i }),
    );
    const existingDialog = await screen.findByRole('dialog');
    expect(existingDialog).toHaveTextContent('Existing Book');
    await user.click(
      within(existingDialog).getByRole('button', { name: /close dialog/i }),
    );

    // 4. Server 415 rejection shows actionable reason and Choose another file
    await user.click(screen.getByRole('button', { name: /upload book/i }));
    dialog = screen.getByRole('dialog');
    await user.upload(
      within(dialog).getByLabelText(/choose a pdf or epub file/i),
      new File(['bad'], 'locked.pdf', { type: 'application/pdf' }),
    );
    await waitFor(() => expect(xhrs).toHaveLength(4));

    act(() => {
      xhrs[3].respond(415, {
        error: {
          code: 'encrypted_pdf',
          message: 'Password-protected PDFs are not supported.',
        },
      });
    });

    expect(
      await within(dialog).findByText(/password-protected pdfs are not supported\./i),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: /choose another file/i }),
    ).toBeInTheDocument();
  });

  it('supports Retry processing on FAILED books and cover artwork upload in BookDetailsDialog', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/library');

    let book = {
      id: 'b-fail',
      folder_id: null,
      title: 'Broken Scan',
      original_filename: 'scan.pdf',
      author: 'Scanner',
      description: null as string | null,
      format: 'PDF',
      has_cover: false,
      processing_status: 'FAILED',
      processing_error: 'Corrupt xref table',
      current_progress: 0,
      furthest_progress: 0,
      last_read_at: null,
      created_at: '2026-12-18T09:00:00Z',
      updated_at: '2026-12-18T09:00:00Z',
    };

    let retried = false;
    let coverUploaded = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = init?.method ?? 'GET';
      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-retry' });
      }
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === '/api/v1/folders') {
        return jsonResponse({ items: [], next_cursor: null });
      }
      if (url.pathname === '/api/v1/books') {
        return jsonResponse({ items: [book], next_cursor: null });
      }
      if (url.pathname === '/api/v1/books/b-fail' && method === 'GET') {
        return jsonResponse(book);
      }
      if (url.pathname === '/api/v1/books/b-fail' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as { title?: string };
        book = { ...book, title: body.title ?? book.title };
        return jsonResponse(book);
      }
      if (url.pathname === '/api/v1/books/b-fail/cover' && method === 'PUT') {
        coverUploaded = true;
        book = { ...book, has_cover: true };
        return jsonResponse(book);
      }
      if (url.pathname === '/api/v1/books/b-fail/retry' && method === 'POST') {
        retried = true;
        book = {
          ...book,
          processing_status: 'PENDING',
          processing_error: null as unknown as string,
        };
        return jsonResponse(
          { book_id: 'b-fail', processing_status: 'PENDING' },
          202,
        );
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 500);
    });

    render(<App />);

    // Open failed book
    await user.click(
      await screen.findByRole('button', { name: /broken scan by scanner/i }),
    );
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/corrupt xref table/i)).toBeInTheDocument();

    // Edit details + upload replacement cover artwork
    await user.click(
      within(dialog).getByRole('button', { name: /edit details/i }),
    );
    const titleInput = within(dialog).getByLabelText(/^title$/i);
    await user.clear(titleInput);
    await user.type(titleInput, 'Edited Before Retry');
    await user.upload(
      within(dialog).getByLabelText(/cover artwork/i),
      new File(['png'], 'cover.png', { type: 'image/png' }),
    );
    await user.click(
      within(dialog).getByRole('button', { name: /save details/i }),
    );

    await waitFor(() => {
      expect(coverUploaded).toBe(true);
    });
    expect(
      await within(dialog).findByText('Edited Before Retry'),
    ).toBeInTheDocument();

    // Trigger Retry processing
    await user.click(
      within(dialog).getByRole('button', { name: /retry processing/i }),
    );
    await waitFor(() => {
      expect(retried).toBe(true);
    });
    expect(
      await within(dialog).findByText(/processing retry queued\./i),
    ).toBeInTheDocument();
  });

  it('rejects malformed 2xx upload and duplicate confirmation responses instead of inventing an empty book or PENDING state', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/library');
    const xhrs = installMockXhr();

    let confirmPayload: unknown = {};
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = init?.method ?? 'GET';
      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-malformed' });
      }
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === '/api/v1/folders') {
        return jsonResponse({ items: [], next_cursor: null });
      }
      if (url.pathname === '/api/v1/books') {
        return jsonResponse({ items: [], next_cursor: null });
      }
      if (url.pathname === '/api/v1/uploads/stage-bad/confirm' && method === 'POST') {
        return jsonResponse(confirmPayload, 202);
      }
      return jsonResponse({ error: { message: 'Unexpected' } }, 500);
    });

    render(<App />);
    await screen.findByRole('button', { name: /upload book/i });

    // 1. Direct upload 202 missing book_id and processing_status
    await user.click(screen.getByRole('button', { name: /upload book/i }));
    let dialog = screen.getByRole('dialog');
    await user.upload(
      within(dialog).getByLabelText(/choose a pdf or epub file/i),
      new File(['%PDF'], 'broken-resp.pdf', { type: 'application/pdf' }),
    );
    await waitFor(() => expect(xhrs).toHaveLength(1));

    act(() => {
      xhrs[0].respond(202, { book_id: '', processing_status: 'UNKNOWN' });
    });

    expect(
      await within(dialog).findByRole('alert'),
    ).toHaveTextContent(/incomplete response/i);
    expect(
      within(dialog).getByRole('button', { name: /choose another file/i }),
    ).toBeInTheDocument();

    // 2. Direct upload 202 with non-JSON body
    await user.click(
      within(dialog).getByRole('button', { name: /choose another file/i }),
    );
    await user.upload(
      within(dialog).getByLabelText(/choose a pdf or epub file/i),
      new File(['%PDF'], 'non-json.pdf', { type: 'application/pdf' }),
    );
    await waitFor(() => expect(xhrs).toHaveLength(2));

    act(() => {
      xhrs[1].respond(202, 'not-json');
    });

    expect(
      await within(dialog).findByRole('alert'),
    ).toHaveTextContent(/unexpected response/i);

    // 3. Duplicate confirmation 202 missing book_id/status
    await user.click(
      within(dialog).getByRole('button', { name: /choose another file/i }),
    );
    await user.upload(
      within(dialog).getByLabelText(/choose a pdf or epub file/i),
      new File(['%PDF'], 'dup-bad-confirm.pdf', { type: 'application/pdf' }),
    );
    await waitFor(() => expect(xhrs).toHaveLength(3));

    act(() => {
      xhrs[2].respond(409, {
        existing_book_id: 'b-existing',
        upload_id: 'stage-bad',
        expires_at: '2026-12-19T16:30:00Z',
      });
    });

    confirmPayload = { book_id: 'b-new' }; // missing processing_status
    await user.click(
      await within(dialog).findByRole('button', { name: /upload anyway/i }),
    );

    dialog = screen.getByRole('dialog');
    expect(
      await within(dialog).findByRole('alert'),
    ).toHaveTextContent(/incomplete response/i);
    expect(
      screen.queryByText(/uploaded "dup-bad-confirm\.pdf"/i),
    ).not.toBeInTheDocument();
  });
});
