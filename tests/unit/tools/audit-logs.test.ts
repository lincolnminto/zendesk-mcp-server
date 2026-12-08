import { mkdtemp, readdir, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAdminTools } from '../../../src/tools/admin';
import { mswServer } from '../../setup';

const API = 'https://testsubdomain.zendesk.com/api/v2/audit_logs';
let root: string;
const tool = () => {
  const found = createAdminTools({
    subdomain: 'testsubdomain',
    getToken: () => 'test-token',
    exportDir: root,
  }).find((candidate) => candidate.name === 'export_audit_logs');
  if (!found) throw new Error('export_audit_logs missing');
  return found;
};
const run = (params: Record<string, unknown> = {}) => {
  const current = tool();
  return current.handler(current.inputSchema.parse(params));
};
const manifest = async () => {
  const [folder] = await readdir(root);
  return JSON.parse(await readFile(join(root, String(folder), 'manifest.json'), 'utf8'));
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'audit-logs-'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('export_audit_logs', () => {
  it.each([
    { source_id: 1 },
    { source_type: '' },
    { source_type: '   ' },
    { source_type: ' ', source_id: 1 },
    { created_before: '2026-01-02T00:00:00Z' },
    { created_after: '2026-01-02T00:00:00Z', created_before: '2026-01-01T00:00:00Z' },
    { created_after: '2026-01-02T00:00:00Z', created_before: '2026-01-02T00:00:00Z' },
    { created_after: 'yesterday' },
    { source_id: 0 },
    { actor_id: -1 },
    { action: 'delete' },
  ])('rejects invalid input %j', (params) => {
    expect(tool().inputSchema.safeParse(params).success).toBe(false);
  });

  it.each([401, 403, 404, 429, 400])(
    'never splits HTTP %s unless an eligible 4xx reports timeout',
    async (status) => {
      let calls = 0;
      mswServer.use(
        http.get(API, () => {
          calls++;
          return HttpResponse.text(status === 400 ? 'Invalid filter' : 'Timeout', {
            status,
            headers: { 'Retry-After': '0' },
          });
        }),
      );
      await expect(
        run({ created_after: '2026-01-01T00:00:00Z', created_before: '2026-01-05T00:00:00Z' }),
      ).rejects.toThrow();
      expect(calls).toBe(status === 429 ? 3 : 1);
      expect((await manifest()).windows).toHaveLength(1);
    },
  );

  it.each([true, false])(
    'splits only client deadline network failures (timeout: %s)',
    async (timeout) => {
      let attempts = 0;
      vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
        attempts++;
        return timeout && attempts <= 3
          ? AbortSignal.abort(
              new Error('fetch failed', {
                cause: new DOMException('deadline reached', 'TimeoutError'),
              }),
            )
          : new AbortController().signal;
      });
      mswServer.use(
        http.get(API, () =>
          timeout
            ? HttpResponse.json({
                audit_logs: [],
                meta: { has_more: false },
                links: { next: null },
              })
            : HttpResponse.error(),
        ),
      );
      const pending = run({
        created_after: '2026-01-01T00:00:00Z',
        created_before: '2026-01-05T00:00:00Z',
      });
      if (timeout) {
        await pending;
        expect((await manifest()).windows).toHaveLength(2);
        expect(attempts).toBe(5);
      } else {
        await expect(pending).rejects.toMatchObject({ name: 'ZendeskNetworkError' });
        expect(attempts).toBe(3);
        expect((await manifest()).windows).toHaveLength(1);
      }
    },
  );

  // Long windows fail; the halves (two days each) answer.
  const failLongWindows = (failure: () => Response) =>
    mswServer.use(
      http.get(API, ({ request }) => {
        const [start, end] = new URL(request.url).searchParams.getAll('filter[created_at][]');
        if (Number(new Date(String(end))) - Number(new Date(String(start))) > 3 * 86_400_000)
          return failure();
        return HttpResponse.json({
          audit_logs: [],
          meta: { has_more: false },
          links: { next: null },
        });
      }),
    );

  it('splits on HTTP 408 even when its body does not say timeout', async () => {
    failLongWindows(() => new HttpResponse(null, { status: 408 }));
    await run({ created_after: '2026-01-01T00:00:00Z', created_before: '2026-01-05T00:00:00Z' });
    expect((await manifest()).windows).toHaveLength(2);
  });

  it('splits when the client deadline expires while the body is read', async () => {
    failLongWindows(
      () =>
        new HttpResponse(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"audit_logs":['));
              controller.error(new DOMException('deadline reached', 'TimeoutError'));
            },
          }),
          { headers: { 'Content-Type': 'application/json' } },
        ),
    );
    await run({ created_after: '2026-01-01T00:00:00Z', created_before: '2026-01-05T00:00:00Z' });
    expect((await manifest()).windows).toHaveLength(2);
  });

  it('refuses a symlinked export directory given with a trailing slash', async () => {
    const destination = root;
    const parent = await mkdtemp(join(tmpdir(), 'audit-link-'));
    await symlink(destination, join(parent, 'export'));
    root = `${join(parent, 'export')}/`;
    await expect(run()).rejects.toThrow('real local directories');
    expect(await readdir(destination)).toEqual([]);
  });

  it('refuses a symlinked export directory without writing through it', async () => {
    const destination = root;
    const parent = await mkdtemp(join(tmpdir(), 'audit-link-'));
    root = join(parent, 'export');
    await symlink(destination, root);
    await expect(run()).rejects.toThrow('real local directories');
    expect(await readdir(destination)).toEqual([]);
  });

  it('rejects a next link equal to the first request before fetching it again', async () => {
    let calls = 0;
    mswServer.use(
      http.get(API, ({ request }) => {
        calls++;
        const url = new URL(request.url);
        url.searchParams.sort();
        return HttpResponse.json({
          audit_logs: [],
          meta: { has_more: true },
          links: { next: url.href },
        });
      }),
    );
    await expect(
      run({ created_after: '2026-01-01T00:00:00Z', created_before: '2026-01-05T00:00:00Z' }),
    ).rejects.toThrow('pagination link repeated');
    expect(calls).toBe(1);
  });

  it('signs in before creating a folder and never reuses a timestamped folder', async () => {
    const denied = createAdminTools({
      subdomain: 'testsubdomain',
      exportDir: root,
      getToken: () => {
        throw new Error('Sign in required');
      },
    }).find((candidate) => candidate.name === 'export_audit_logs');
    await expect(denied?.handler({})).rejects.toThrow('Sign in required');
    expect(await readdir(root)).toEqual([]);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-04-01T00:00:00Z'));
    mswServer.use(
      http.get(API, () =>
        HttpResponse.json({ audit_logs: [], meta: { has_more: false }, links: { next: null } }),
      ),
    );
    await run();
    await expect(run()).rejects.toThrow(/EEXIST/);
    expect(await readdir(root)).toEqual(['testsubdomain-auditlogs-2026-04-01T00-00-00-000Z']);
  });

  it('exports no-range queries with normalized filters and an empty complete manifest', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-04-01T00:00:00Z'));
    mswServer.use(
      http.get(API, ({ request }) => {
        const params = new URL(request.url).searchParams;
        expect(params.has('filter[created_at][]')).toBe(false);
        expect(params.get('filter[source_type]')).toBe('rule');
        expect(params.get('filter[source_id]')).toBe('12');
        expect(params.get('filter[actor_id]')).toBe('34');
        expect(params.get('filter[action]')).toBe('update');
        return HttpResponse.json({
          audit_logs: [],
          meta: { has_more: false },
          links: { next: null },
        });
      }),
    );
    await run({ source_type: 'rule', source_id: 12, actor_id: 34, action: 'update' });
    expect(await manifest()).toMatchInlineSnapshot(`
      {
        "complete": true,
        "count": 0,
        "endpoint": "/api/v2/audit_logs",
        "exported_at": "2026-04-01T00:00:00.000Z",
        "filters": {
          "action": "update",
          "actor_id": 34,
          "source_id": 12,
          "source_type": "rule",
        },
        "first_created_at": null,
        "last_created_at": null,
        "sort_order": "asc",
        "subdomain": "testsubdomain",
        "windows": [
          {
            "count": 0,
            "end": null,
            "start": null,
          },
        ],
      }
    `);
  });

  it('defaults the range end to now and normalizes UTC offsets', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-16T00:00:00Z'));
    mswServer.use(
      http.get(API, ({ request }) => {
        expect(new URL(request.url).searchParams.getAll('filter[created_at][]')).toEqual([
          '2026-01-15T00:00:00.000Z',
          '2026-01-16T00:00:00.000Z',
        ]);
        return HttpResponse.json({
          audit_logs: [],
          meta: { has_more: false },
          links: { next: null },
        });
      }),
    );
    await run({ created_after: '2026-01-14T21:00:00-03:00' });
    expect((await manifest()).filters).toEqual({
      created_after: '2026-01-15T00:00:00.000Z',
      created_before: '2026-01-16T00:00:00.000Z',
    });
  });

  it('fetches descending windows in reverse order and reports chronological min/max', async () => {
    const starts: string[] = [];
    mswServer.use(
      http.get(API, ({ request }) => {
        const params = new URL(request.url).searchParams;
        expect(params.get('sort')).toBe('-created_at');
        const start = String(params.get('filter[created_at][]'));
        starts.push(start);
        return HttpResponse.json({
          audit_logs: [{ id: starts.length, created_at: start }],
          meta: { has_more: false },
          links: { next: null },
        });
      }),
    );
    await run({
      created_after: '2026-01-15T00:00:00Z',
      created_before: '2026-03-10T00:00:00Z',
      sort_order: 'desc',
    });
    expect(starts).toEqual([
      '2026-03-01T00:00:00.000Z',
      '2026-02-01T00:00:00.000Z',
      '2026-01-15T00:00:00.000Z',
    ]);
    expect(await manifest()).toMatchObject({
      first_created_at: '2026-01-15T00:00:00.000Z',
      last_created_at: '2026-03-01T00:00:00.000Z',
    });
  });

  it.each([500, 422])(
    'bisects failed month windows after retries for status %s and deduplicates halves',
    async (status) => {
      const ranges: string[][] = [];
      mswServer.use(
        http.get(API, ({ request }) => {
          const range = new URL(request.url).searchParams.getAll('filter[created_at][]');
          ranges.push(range);
          const [start, end] = range;
          if (Number(new Date(String(end))) - Number(new Date(String(start))) > 16 * 86_400_000)
            return HttpResponse.text(
              status === 500 ? 'Service unavailable' : 'Database TIMEOUT error',
              { status },
            );
          return HttpResponse.json({
            audit_logs: [{ id: 1, created_at: '2026-01-16T12:00:00Z' }],
            meta: { has_more: false },
            links: { next: null },
          });
        }),
      );
      await run({ created_after: '2026-01-01T00:00:00Z', created_before: '2026-03-01T00:00:00Z' });
      const attempts = status === 500 ? 3 : 1;
      expect(ranges.slice(0, attempts)).toEqual(
        Array.from({ length: attempts }, () => [
          '2026-01-01T00:00:00.000Z',
          '2026-02-01T00:00:00.000Z',
        ]),
      );
      expect((await manifest()).windows).toEqual([
        { start: '2026-01-01T00:00:00.000Z', end: '2026-01-16T12:00:00.000Z', count: 1 },
        { start: '2026-01-16T12:00:00.000Z', end: '2026-02-01T00:00:00.000Z', count: 0 },
        { start: '2026-02-01T00:00:00.000Z', end: '2026-02-15T00:00:00.000Z', count: 0 },
        { start: '2026-02-15T00:00:00.000Z', end: '2026-03-01T00:00:00.000Z', count: 0 },
      ]);
      expect((await manifest()).count).toBe(1);
    },
  );

  it('propagates a timeout at one day and writes a failed manifest', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-04-01T00:00:00Z'));
    let requests = 0;
    mswServer.use(
      http.get(API, () => {
        requests += 1;
        return HttpResponse.text('Database timeout error', { status: 500 });
      }),
    );
    await expect(
      run({ created_after: '2026-01-01T00:00:00Z', created_before: '2026-01-02T00:00:00Z' }),
    ).rejects.toThrow('Database timeout error');
    expect(requests).toBe(3);
    expect(await manifest()).toMatchInlineSnapshot(`
      {
        "complete": false,
        "count": 0,
        "endpoint": "/api/v2/audit_logs",
        "error": "Zendesk API error 500: Internal Server Error. Database timeout error",
        "exported_at": "2026-04-01T00:00:00.000Z",
        "filters": {
          "created_after": "2026-01-01T00:00:00.000Z",
          "created_before": "2026-01-02T00:00:00.000Z",
        },
        "first_created_at": null,
        "last_created_at": null,
        "sort_order": "asc",
        "subdomain": "testsubdomain",
        "windows": [
          {
            "count": 0,
            "end": "2026-01-02T00:00:00.000Z",
            "start": "2026-01-01T00:00:00.000Z",
          },
        ],
      }
    `);
  });

  it.each([
    'https://other.example/api/v2/audit_logs',
    'https://testsubdomain.zendesk.com/other/audit_logs',
  ])('refuses cursor links outside the account API: %s', async (next) => {
    mswServer.use(
      http.get(API, () =>
        HttpResponse.json({ audit_logs: [], meta: { has_more: true }, links: { next } }),
      ),
    );
    await expect(run()).rejects.toThrow('outside this account API');
    expect((await manifest()).complete).toBe(false);
  });
  it.each(['asc', 'desc'])(
    'keeps streamed records and accurate half counts after a later page fails in %s order',
    async (sort_order) => {
      const ranges: string[][] = [];
      const rows = [
        {
          id: 10,
          created_at: '2026-01-02T00:00:00Z',
          change_description: 'Early synthetic record',
        },
        { id: 20, created_at: '2026-01-04T00:00:00Z', change_description: 'Late synthetic record' },
      ];
      mswServer.use(
        http.get(API, async ({ request }) => {
          const url = new URL(request.url);
          const range = url.searchParams.getAll('filter[created_at][]');
          ranges.push(range);
          if (url.searchParams.has('page[after]')) {
            const [folder] = await readdir(root);
            const written = await readFile(join(root, String(folder), 'audit_logs.ndjson'), 'utf8');
            expect(written).toContain('Early synthetic record');
            expect(written).toContain('Late synthetic record');
            return HttpResponse.text('Timeout', { status: 422 });
          }
          const full =
            range[0] === '2026-01-01T00:00:00.000Z' && range[1] === '2026-01-05T00:00:00.000Z';
          url.searchParams.set('page[after]', 'fails');
          const ordered = sort_order === 'asc' ? rows : [...rows].reverse();
          return HttpResponse.json({
            audit_logs: full ? ordered : [...rows, { id: 30, created_at: '2026-01-03T00:00:00Z' }],
            meta: { has_more: full },
            links: { next: full ? url.href : null },
          });
        }),
      );
      await run({
        created_after: '2026-01-01T00:00:00Z',
        created_before: '2026-01-05T00:00:00Z',
        sort_order,
      });
      const result = await manifest();
      expect(result.count).toBe(3);
      expect(result.complete).toBe(true);
      expect(result.windows).toEqual(
        sort_order === 'asc'
          ? [
              { start: '2026-01-01T00:00:00.000Z', end: '2026-01-03T00:00:00.000Z', count: 2 },
              { start: '2026-01-03T00:00:00.000Z', end: '2026-01-05T00:00:00.000Z', count: 1 },
            ]
          : [
              { start: '2026-01-03T00:00:00.000Z', end: '2026-01-05T00:00:00.000Z', count: 2 },
              { start: '2026-01-01T00:00:00.000Z', end: '2026-01-03T00:00:00.000Z', count: 1 },
            ],
      );
      expect(ranges).toHaveLength(4);
    },
  );

  it.each([
    { status: 503, body: 'Service unavailable', params: {} },
    {
      status: 403,
      body: 'Forbidden',
      params: { created_after: '2026-01-01T00:00:00Z', created_before: '2026-02-01T00:00:00Z' },
    },
    {
      status: 422,
      body: 'timeout',
      params: { created_after: '2026-01-01T00:00:00Z', created_before: '2026-01-01T12:00:00Z' },
    },
  ])(
    'propagates an unbounded, non-retryable or short-window failure: %j',
    async ({ status, body, params }) => {
      let calls = 0;
      mswServer.use(
        http.get(API, () => {
          calls += 1;
          return HttpResponse.text(body, { status });
        }),
      );
      await expect(run(params)).rejects.toThrow();
      expect(calls).toBe(status === 503 ? 3 : 1);
      expect((await manifest()).complete).toBe(false);
    },
  );

  it.each([null, API])(
    'fails instead of silently truncating or looping when a cursor is invalid: %s',
    async (next) => {
      mswServer.use(
        http.get(API, () =>
          HttpResponse.json({ audit_logs: [], meta: { has_more: true }, links: { next } }),
        ),
      );
      await expect(run()).rejects.toThrow(
        next === null ? 'without links.next' : 'pagination link repeated',
      );
    },
  );
  it('splits UTC months, preserves repeated range params on cursor links and deduplicates boundaries', async () => {
    const requests: string[][] = [];
    const records = [
      { id: 1, created_at: '2026-02-01T00:00:00Z', change_description: 'Synthetic change' },
      { id: 2, created_at: '2026-03-01T00:00:00Z', source_id: null },
    ];
    mswServer.use(
      http.get(API, ({ request }) => {
        const url = new URL(request.url);
        const range = url.searchParams.getAll('filter[created_at][]');
        requests.push(range);
        expect(url.searchParams.get('page[size]')).toBe('100');
        expect(url.searchParams.get('sort')).toBe('created_at');
        const more = requests.length === 1;
        url.searchParams.set('page[after]', 'cursor');
        return HttpResponse.json({
          audit_logs: more ? [records[0]] : records,
          meta: { has_more: more },
          links: { next: more ? url.href : null },
        });
      }),
    );
    const result = await run({
      created_after: '2026-01-15T00:00:00Z',
      created_before: '2026-03-10T00:00:00Z',
    });
    expect(requests).toEqual([
      ['2026-01-15T00:00:00.000Z', '2026-02-01T00:00:00.000Z'],
      ['2026-01-15T00:00:00.000Z', '2026-02-01T00:00:00.000Z'],
      ['2026-02-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'],
      ['2026-03-01T00:00:00.000Z', '2026-03-10T00:00:00.000Z'],
    ]);
    const summary = JSON.parse(String(result.content[0]?.['text']));
    expect(summary.count).toBe(2);
    expect(summary.windows).toBe(3);
    expect(Object.keys(summary).sort()).toEqual([
      'count',
      'first_created_at',
      'folder',
      'last_created_at',
      'windows',
    ]);
    const rows = (await readFile(join(summary.folder, 'audit_logs.ndjson'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(rows).toEqual(records);
    expect((await manifest()).complete).toBe(true);
  });
});
