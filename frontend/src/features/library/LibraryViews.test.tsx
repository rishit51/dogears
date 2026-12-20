import { render, screen, waitFor, within } from '@testing-library/react';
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

describe('M3 Library, Folders, Moves, Book Details, and Trash', () => {
  afterEach(() => {
    clearCsrfToken();
    vi.restoreAllMocks();
  });

  it('shows Continue Reading on Home with resume vs furthest progress and filters Library via search and folders', async () => {
    const user = userEvent.setup();
    const folders = [
      {
        id: 'folder-phil',
        parent_id: null,
        name: 'Philosophy',
        created_at: '2026-12-10T10:00:00Z',
        updated_at: '2026-12-10T10:00:00Z',
      },
      {
        id: 'folder-stoic',
        parent_id: 'folder-phil',
        name: 'Stoicism',
        created_at: '2026-12-11T10:00:00Z',
        updated_at: '2026-12-11T10:00:00Z',
      },
    ];
    const books = [
      {
        id: 'book-processing',
        folder_id: null,
        title: 'Still Processing',
        original_filename: 'processing.pdf',
        author: 'Author X',
        format: 'PDF',
        has_cover: false,
        processing_status: 'PROCESSING',
        current_progress: 99,
        furthest_progress: 99,
        last_read_at: '2026-12-19T12:00:00Z',
        created_at: '2026-12-19T09:00:00Z',
        updated_at: '2026-12-19T09:00:00Z',
      },
      {
        id: 'book-meditations',
        folder_id: 'folder-stoic',
        title: 'Meditations',
        original_filename: 'meditations.epub',
        author: 'Marcus Aurelius',
        format: 'EPUB',
        has_cover: false,
        processing_status: 'READY',
        current_progress: 40,
        furthest_progress: 95,
        last_read_at: '2026-12-19T10:00:00Z',
        created_at: '2026-12-18T09:00:00Z',
        updated_at: '2026-12-19T10:00:00Z',
      },
      {
        id: 'book-root',
        folder_id: null,
        title: 'Root Essay',
        original_filename: 'essay.pdf',
        author: 'Seneca',
        format: 'PDF',
        has_cover: false,
        processing_status: 'READY',
        current_progress: 0,
        furthest_progress: 0,
        last_read_at: null,
        created_at: '2026-12-17T09:00:00Z',
        updated_at: '2026-12-17T09:00:00Z',
      },
    ];

    let sawLastReadQuery = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === '/api/v1/folders') {
        const parentId = url.searchParams.get('parent_id');
        return jsonResponse({
          items: folders.filter((f) => f.parent_id === (parentId || null)),
          next_cursor: null,
        });
      }
      if (url.pathname === '/api/v1/books') {
        const sort = url.searchParams.get('sort');
        const limit = url.searchParams.get('limit');
        if (sort === 'last_read' && limit === '1') {
          sawLastReadQuery = true;
          return jsonResponse({ items: [books[1]], next_cursor: null });
        }
        const folderId = url.searchParams.get('folder_id');
        const q = (url.searchParams.get('q') ?? '').toLowerCase();
        const filtered = books.filter((b) => {
          if (folderId === 'root' && b.folder_id !== null) return false;
          if (folderId && folderId !== 'root' && b.folder_id !== folderId) {
            return false;
          }
          if (
            q &&
            !`${b.title} ${b.author ?? ''} ${b.original_filename}`
              .toLowerCase()
              .includes(q)
          ) {
            return false;
          }
          return true;
        });
        return jsonResponse({ items: filtered, next_cursor: null });
      }
      return jsonResponse({ error: { message: 'Unexpected call' } }, 500);
    });

    render(<App />);

    const resumeRegion = await screen.findByRole('region', {
      name: /continue reading/i,
    });
    expect(await within(resumeRegion).findByText('Meditations')).toBeInTheDocument();
    expect(sawLastReadQuery).toBe(true);
    expect(within(resumeRegion).getByText('40%')).toBeInTheDocument();
    expect(
      within(resumeRegion).getByText(/furthest reached: 95%/i),
    ).toBeInTheDocument();

    // Navigate to Library and drill into Philosophy -> Stoicism
    await user.click(screen.getByRole('link', { name: /^library$/i }));
    await user.click(await screen.findByRole('button', { name: /^philosophy$/i }));
    expect(
      await screen.findByRole('heading', { name: /^philosophy$/i }),
    ).toBeInTheDocument();

    await user.click(await screen.findByRole('button', { name: /^stoicism$/i }));
    expect(
      await screen.findByRole('heading', { name: /^stoicism$/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('navigation', { name: /folder breadcrumbs/i }),
    ).toHaveTextContent('My Library/Philosophy/Stoicism');
    expect(
      screen.getByRole('button', { name: /meditations by marcus aurelius/i }),
    ).toBeInTheDocument();

    // Search with zero matches shows "No matches" + Clear search
    const searchInput = screen.getByLabelText(/search library/i);
    await user.type(searchInput, 'zzzz-missing');
    expect(
      await screen.findByText(/no matches for “zzzz-missing”/i),
    ).toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: /clear search/i })[0]);
    expect(
      await screen.findByRole('button', { name: /meditations by marcus aurelius/i }),
    ).toBeInTheDocument();
  });

  it('creates, renames, deletes folders, bulk-moves books via MoveDialog, and enforces cycle guards', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/library');

    let folders = [
      {
        id: 'f-parent',
        parent_id: null,
        name: 'Classics',
        created_at: '2026-12-10T10:00:00Z',
        updated_at: '2026-12-10T10:00:00Z',
      },
      {
        id: 'f-child',
        parent_id: 'f-parent',
        name: 'Greek',
        created_at: '2026-12-11T10:00:00Z',
        updated_at: '2026-12-11T10:00:00Z',
      },
    ];
    let books = [
      {
        id: 'b-1',
        folder_id: null as string | null,
        title: 'Odyssey',
        original_filename: 'odyssey.epub',
        author: 'Homer',
        format: 'EPUB',
        has_cover: false,
        processing_status: 'READY',
        current_progress: 12,
        furthest_progress: 12,
        last_read_at: null,
        created_at: '2026-12-18T09:00:00Z',
        updated_at: '2026-12-18T09:00:00Z',
      },
    ];

    const moveCalls: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = init?.method ?? 'GET';

      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-m3' });
      }
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === '/api/v1/folders' && method === 'GET') {
        const parentId = url.searchParams.get('parent_id');
        return jsonResponse({
          items: folders.filter((f) => f.parent_id === (parentId || null)),
          next_cursor: null,
        });
      }
      if (url.pathname === '/api/v1/folders' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          name: string;
          parent_id: string | null;
        };
        const created = {
          id: 'f-new',
          parent_id: body.parent_id,
          name: body.name,
          created_at: '2026-12-19T12:00:00Z',
          updated_at: '2026-12-19T12:00:00Z',
        };
        folders = [...folders, created];
        return jsonResponse(created, 201);
      }
      if (url.pathname === '/api/v1/folders/f-new' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as { name: string };
        folders = folders.map((f) =>
          f.id === 'f-new' ? { ...f, name: body.name } : f,
        );
        return jsonResponse(folders.find((f) => f.id === 'f-new'));
      }
      if (url.pathname === '/api/v1/folders/f-new' && method === 'DELETE') {
        folders = folders.filter((f) => f.id !== 'f-new');
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/v1/books' && method === 'GET') {
        const folderId = url.searchParams.get('folder_id');
        const filtered = books.filter((b) =>
          folderId === 'root'
            ? b.folder_id === null
            : folderId
              ? b.folder_id === folderId
              : true,
        );
        return jsonResponse({ items: filtered, next_cursor: null });
      }
      if (url.pathname === '/api/v1/moves' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          book_ids: string[];
          folder_ids: string[];
          destination_id: string | null;
        };
        moveCalls.push(body);
        books = books.map((b) =>
          body.book_ids.includes(b.id)
            ? { ...b, folder_id: body.destination_id }
            : b,
        );
        return new Response(null, { status: 204 });
      }
      return jsonResponse({ error: { message: 'Unexpected call' } }, 500);
    });

    render(<App />);

    expect(
      await screen.findByRole('button', { name: /odyssey by homer/i }),
    ).toBeInTheDocument();

    // 1. Create folder
    await user.click(screen.getByRole('button', { name: /new folder/i }));
    const createDialog = screen.getByRole('dialog');
    await user.type(
      within(createDialog).getByLabelText(/folder name/i),
      'Poetry',
    );
    await user.click(
      within(createDialog).getByRole('button', { name: /create folder/i }),
    );
    expect(
      await screen.findByRole('button', { name: /^poetry$/i }),
    ).toBeInTheDocument();

    // 2. Rename folder via folder options
    await user.click(
      screen.getByRole('button', { name: /folder options for poetry/i }),
    );
    await user.click(screen.getByRole('button', { name: /rename folder/i }));
    const renameDialog = screen.getByRole('dialog');
    const renameInput = within(renameDialog).getByLabelText(/folder name/i);
    await user.clear(renameInput);
    await user.type(renameInput, 'Epic Poetry');
    await user.click(
      within(renameDialog).getByRole('button', { name: /save name/i }),
    );
    expect(
      await screen.findByRole('button', { name: /^epic poetry$/i }),
    ).toBeInTheDocument();

    // 3. Verify MoveDialog blocks moving Classics into itself / child Greek
    await user.click(
      screen.getByRole('button', { name: /folder options for classics/i }),
    );
    await user.click(screen.getByRole('button', { name: /move folder/i }));
    const folderMoveDialog = screen.getByRole('dialog');
    const classicsOption = await within(folderMoveDialog).findByRole('button', {
      name: /^classics/i,
    });
    expect(classicsOption).toBeDisabled();
    await user.click(within(folderMoveDialog).getByRole('button', { name: /cancel/i }));

    // 4. Bulk select Odyssey and move into Classics
    await user.click(screen.getByRole('button', { name: /select items/i }));
    await user.click(screen.getByLabelText(/select odyssey/i));
    await user.click(screen.getByRole('button', { name: /move selected/i }));
    const moveDialog = screen.getByRole('dialog');
    await user.click(
      await within(moveDialog).findByRole('button', { name: /^classics/i }),
    );
    await user.click(
      within(moveDialog).getByRole('button', { name: /move here/i }),
    );

    await waitFor(() => {
      expect(moveCalls).toEqual([
        { book_ids: ['b-1'], folder_ids: [], destination_id: 'f-parent' },
      ]);
    });

    // 5. Delete Epic Poetry with promotion confirmation
    await user.click(
      screen.getByRole('button', { name: /folder options for epic poetry/i }),
    );
    await user.click(screen.getByRole('button', { name: /delete folder/i }));
    const deleteDialog = screen.getByRole('dialog');
    expect(deleteDialog).toHaveTextContent(/including trashed books/i);
    await user.click(
      within(deleteDialog).getByRole('button', { name: /delete folder/i }),
    );
    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: /^epic poetry$/i }),
      ).not.toBeInTheDocument();
    });
  });

  it('edits book metadata, moves a book to trash, and restores it from Trash within 30 days', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/library');

    let book = {
      id: 'b-edit',
      folder_id: null as string | null,
      title: 'Draft Title',
      original_filename: 'draft.pdf',
      author: 'Anon' as string | null,
      description: 'Original summary' as string | null,
      format: 'PDF',
      page_count: 120,
      file_size_bytes: 2048000,
      has_cover: false,
      processing_status: 'READY',
      current_progress: 0,
      furthest_progress: 0,
      last_read_at: null,
      created_at: '2026-12-18T09:00:00Z',
      updated_at: '2026-12-18T09:00:00Z',
      deleted_at: null as string | null,
    };

    const second = { ...book, id: 'b-second', title: 'Second Book' };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://localhost');
      const method = init?.method ?? 'GET';

      if (url.pathname === '/api/v1/auth/csrf') {
        return jsonResponse({ token: 'csrf-trash' });
      }
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === '/api/v1/folders') {
        return jsonResponse({ items: [], next_cursor: null });
      }
      if (url.pathname === '/api/v1/books' && method === 'GET') {
        const trashed = url.searchParams.get('trashed') === 'true';
        const matches = Boolean(book.deleted_at) === trashed;
        return jsonResponse({
          items: [
            ...(matches ? [book] : []),
            ...(Boolean(second.deleted_at) === trashed ? [second] : []),
          ],
          next_cursor: null,
        });
      }
      if (url.pathname === '/api/v1/books/b-second') {
        if (method === 'DELETE') {
          second.deleted_at = new Date().toISOString();
          return new Response(null, { status: 204 });
        }
        return jsonResponse(second);
      }
      if (url.pathname === '/api/v1/books/b-edit' && method === 'GET') {
        return jsonResponse(book);
      }
      if (url.pathname === '/api/v1/books/b-edit' && method === 'PATCH') {
        const patch = JSON.parse(String(init?.body)) as {
          title?: string;
          author?: string | null;
          description?: string | null;
        };
        book = {
          ...book,
          title: patch.title ?? book.title,
          author: patch.author ?? null,
          description: patch.description ?? null,
        };
        return jsonResponse(book);
      }
      if (url.pathname === '/api/v1/books/b-edit' && method === 'DELETE') {
        book = {
          ...book,
          deleted_at: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(),
        };
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/v1/books/b-edit/restore' && method === 'POST') {
        book = { ...book, deleted_at: null };
        return jsonResponse(book);
      }
      return jsonResponse({ error: { message: 'Unexpected call' } }, 500);
    });

    render(<App />);

    // Open book details via ••• options & edit title
    await user.click(
      await screen.findByRole('button', { name: /book options for draft title/i }),
    );
    const detailsDialog = screen.getByRole('dialog');
    await user.click(
      within(detailsDialog).getByRole('button', { name: /edit details/i }),
    );
    const titleInput = within(detailsDialog).getByLabelText(/^title$/i);
    await user.clear(titleInput);
    await user.type(titleInput, 'Published Title');
    await user.click(
      within(detailsDialog).getByRole('button', { name: /save details/i }),
    );

    expect(
      await within(detailsDialog).findByText('Published Title'),
    ).toBeInTheDocument();

    // Move to trash
    await user.click(
      within(detailsDialog).getByRole('button', { name: /move to trash/i }),
    );
    expect(await screen.findByText(/moved book to trash\./i)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /published title/i }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /book options for second book/i }));
    const trashSecond = within(screen.getByRole('dialog')).getByRole('button', {
      name: /move to trash/i,
    });
    expect(trashSecond).toBeEnabled();
    await user.click(trashSecond);
    await waitFor(() => expect(second.deleted_at).not.toBeNull());

    // Open Trash view, check retention countdown, and restore
    await user.click(screen.getByRole('link', { name: /^trash$/i }));
    expect(await screen.findByText(/25 days left/i)).toBeInTheDocument();
    const published = await screen.findByText('Published Title');
    await user.click(within(published.closest<HTMLElement>('.dogear-book-tile')!).getByRole('button', { name: /^restore$/i }));
    expect(
      await screen.findByText(/restored "published title"/i),
    ).toBeInTheDocument();
  });

  it('paginates all sibling folders via next_cursor in LibraryBrowser and MoveDialog, and clears hidden selections on search change', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/library');

    const page1Folders = [
      {
        id: 'f-1',
        parent_id: null,
        name: 'Alpha Shelf',
        created_at: '2026-12-10T10:00:00Z',
        updated_at: '2026-12-10T10:00:00Z',
      },
    ];
    const page2Folders = [
      {
        id: 'f-2',
        parent_id: null,
        name: 'Zeta Shelf',
        created_at: '2026-12-11T10:00:00Z',
        updated_at: '2026-12-11T10:00:00Z',
      },
    ];
    const books = [
      {
        id: 'b-a',
        folder_id: null,
        title: 'Alpha Book',
        original_filename: 'alpha.pdf',
        author: 'A',
        format: 'PDF',
        has_cover: false,
        processing_status: 'READY',
        current_progress: 0,
        furthest_progress: 0,
        last_read_at: null,
        created_at: '2026-12-18T09:00:00Z',
        updated_at: '2026-12-18T09:00:00Z',
      },
      {
        id: 'b-b',
        folder_id: null,
        title: 'Beta Book',
        original_filename: 'beta.pdf',
        author: 'B',
        format: 'PDF',
        has_cover: false,
        processing_status: 'READY',
        current_progress: 0,
        furthest_progress: 0,
        last_read_at: null,
        created_at: '2026-12-18T09:00:00Z',
        updated_at: '2026-12-18T09:00:00Z',
      },
    ];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/v1/me') {
        return jsonResponse(USER);
      }
      if (url.pathname === '/api/v1/folders') {
        const cursor = url.searchParams.get('cursor');
        const parentId = url.searchParams.get('parent_id');
        if (parentId) {
          return jsonResponse({ items: [], next_cursor: null });
        }
        return cursor === 'page-2'
          ? jsonResponse({ items: page2Folders, next_cursor: null })
          : jsonResponse({ items: page1Folders, next_cursor: 'page-2' });
      }
      if (url.pathname === '/api/v1/books') {
        const q = (url.searchParams.get('q') ?? '').toLowerCase();
        return jsonResponse({
          items: q
            ? books.filter((b) => b.title.toLowerCase().includes(q))
            : books,
          next_cursor: null,
        });
      }
      return jsonResponse({ error: { message: 'Unexpected call' } }, 500);
    });

    render(<App />);

    // Sibling folder from page 2 is visible in LibraryBrowser
    expect(
      await screen.findByRole('button', { name: /^zeta shelf$/i }),
    ).toBeInTheDocument();

    // Select Alpha Book, then filter search to "Beta" -> hidden selection must clear
    await user.click(screen.getByRole('button', { name: /select items/i }));
    await user.click(screen.getByLabelText(/select alpha book/i));
    expect(screen.getByText('1 selected')).toBeInTheDocument();

    await user.type(screen.getByLabelText(/search library/i), 'Beta');
    await waitFor(() => {
      expect(screen.getByText('0 selected')).toBeInTheDocument();
    });
    expect(
      screen.getByRole('button', { name: /move selected/i }),
    ).toBeDisabled();

    // Select Beta Book and verify Zeta Shelf from page 2 is selectable in MoveDialog
    await user.click(screen.getByLabelText(/select beta book/i));
    await user.click(screen.getByRole('button', { name: /move selected/i }));
    const moveDialog = screen.getByRole('dialog');
    expect(
      await within(moveDialog).findByRole('button', { name: /^zeta shelf/i }),
    ).toBeInTheDocument();
  });

  it('ignores stale Load More and MoveDialog destination responses after query/navigation changes', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/library');

    let resolveLateLoadMore!: (res: Response) => void;
    let resolveLateChildBrowse!: (res: Response) => void;

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/v1/me') {
        return Promise.resolve(jsonResponse(USER));
      }
      if (url.pathname === '/api/v1/folders') {
        const parentId = url.searchParams.get('parent_id');
        if (parentId === 'f-slow') {
          return new Promise<Response>((resolve) => {
            resolveLateChildBrowse = resolve;
          });
        }
        return Promise.resolve(
          jsonResponse({
            items: [
              {
                id: 'f-slow',
                parent_id: null,
                name: 'Slow Folder',
                created_at: '2026-12-10T10:00:00Z',
                updated_at: '2026-12-10T10:00:00Z',
              },
            ],
            next_cursor: null,
          }),
        );
      }
      if (url.pathname === '/api/v1/books') {
        const cursor = url.searchParams.get('cursor');
        const q = url.searchParams.get('q') ?? '';
        if (cursor === 'c-2') {
          return new Promise<Response>((resolve) => {
            resolveLateLoadMore = resolve;
          });
        }
        if (q === 'fresh') {
          return Promise.resolve(
            jsonResponse({
              items: [
                {
                  id: 'b-fresh',
                  folder_id: null,
                  title: 'Fresh Match',
                  original_filename: 'fresh.pdf',
                  author: 'New',
                  format: 'PDF',
                  has_cover: false,
                  processing_status: 'READY',
                  current_progress: 0,
                  furthest_progress: 0,
                  last_read_at: null,
                  created_at: '2026-12-18T09:00:00Z',
                  updated_at: '2026-12-18T09:00:00Z',
                },
              ],
              next_cursor: null,
            }),
          );
        }
        return Promise.resolve(
          jsonResponse({
            items: [
              {
                id: 'b-first',
                folder_id: null,
                title: 'First Page Book',
                original_filename: 'first.pdf',
                author: 'One',
                format: 'PDF',
                has_cover: false,
                processing_status: 'READY',
                current_progress: 0,
                furthest_progress: 0,
                last_read_at: null,
                created_at: '2026-12-18T09:00:00Z',
                updated_at: '2026-12-18T09:00:00Z',
              },
            ],
            next_cursor: 'c-2',
          }),
        );
      }
      return Promise.resolve(jsonResponse({ error: { message: 'Unexpected' } }, 500));
    });

    render(<App />);

    // Trigger Load More, then immediately change search query before it resolves
    await user.click(await screen.findByRole('button', { name: /load more books/i }));
    await user.type(screen.getByLabelText(/search library/i), 'fresh');

    expect(
      await screen.findByRole('button', { name: /fresh match by new/i }),
    ).toBeInTheDocument();

    // Now resolve the stale Load More request — its book must NOT appear
    resolveLateLoadMore(
      jsonResponse({
        items: [
          {
            id: 'b-stale',
            folder_id: null,
            title: 'Stale Page Two',
            original_filename: 'stale.pdf',
            author: 'Old',
            format: 'PDF',
            has_cover: false,
            processing_status: 'READY',
            current_progress: 0,
            furthest_progress: 0,
            last_read_at: null,
            created_at: '2026-12-18T09:00:00Z',
            updated_at: '2026-12-18T09:00:00Z',
          },
        ],
        next_cursor: null,
      }),
    );

    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: /stale page two/i }),
      ).not.toBeInTheDocument();
    });

    // Test MoveDialog late destination response guard
    await user.click(screen.getByRole('button', { name: /select items/i }));
    await user.click(screen.getByLabelText(/select fresh match/i));
    await user.click(screen.getByRole('button', { name: /move selected/i }));

    const moveDialog = screen.getByRole('dialog');
    await user.click(
      await within(moveDialog).findByRole('button', { name: /open folder slow folder/i }),
    );
    // Quickly navigate back to Library root before Slow Folder resolves
    await user.click(
      within(moveDialog).getByRole('button', { name: /^library root$/i }),
    );
    expect(
      await within(moveDialog).findByRole('button', { name: /^slow folder/i }),
    ).toBeInTheDocument();

    // Resolve the stale child browse for Slow Folder — must NOT overwrite Library root list
    resolveLateChildBrowse(
      jsonResponse({
        items: [
          {
            id: 'f-stale-child',
            parent_id: 'f-slow',
            name: 'Stale Subfolder',
            created_at: '2026-12-12T10:00:00Z',
            updated_at: '2026-12-12T10:00:00Z',
          },
        ],
        next_cursor: null,
      }),
    );

    await waitFor(() => {
      expect(
        within(moveDialog).queryByText('Stale Subfolder'),
      ).not.toBeInTheDocument();
    });
  });
});
