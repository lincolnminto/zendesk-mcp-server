import { createReadStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import * as z from 'zod/v4';
import { isZendeskNetworkError } from '../client/retry';
import { type QueryParams, ZendeskApiError, zendeskGet } from '../client/zendesk-api';
import { getBaseUrl } from '../constants';
import type { ToolContext, ToolDefinition } from '../tools/definitions';
import { snapshotDirName } from './account-config';
import { appendPage, safeDirectory, snapshotFile, writeManifest } from './ndjson';

const inputSchema = z
  .object({
    source_type: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Audit source type, e.g. user, rule or user_suspension. Omit for all types.'),
    source_id: z
      .int()
      .positive()
      .optional()
      .describe('Source record ID; requires source_type. Omit for all sources of that type.'),
    action: z
      .enum(['create', 'destroy', 'exported', 'login', 'update'])
      .optional()
      .describe('Change action to include. Omit for every action.'),
    actor_id: z
      .int()
      .positive()
      .optional()
      .describe('ID of the user or system that initiated the change. Omit for all actors.'),
    created_after: z.iso
      .datetime({ offset: true })
      .optional()
      .describe(
        'ISO 8601 start of the creation-time range. Omit to export all history without date filters.',
      ),
    created_before: z.iso
      .datetime({ offset: true })
      .optional()
      .describe(
        'ISO 8601 end of the range, later than created_after; requires created_after. Defaults to now when a start is supplied.',
      ),
    sort_order: z
      .enum(['asc', 'desc'])
      .default('asc')
      .describe('Creation-time ordering of windows and records; defaults to asc (oldest first).'),
  })
  .superRefine((input, ctx) => {
    if (input.source_id !== undefined && !input.source_type)
      ctx.addIssue({
        code: 'custom',
        path: ['source_id'],
        message: 'source_id requires source_type',
      });
    if (input.created_before && !input.created_after)
      ctx.addIssue({
        code: 'custom',
        path: ['created_before'],
        message: 'created_before requires created_after',
      });
    if (
      input.created_after &&
      Date.parse(input.created_before ?? new Date().toISOString()) <=
        Date.parse(input.created_after)
    )
      ctx.addIssue({
        code: 'custom',
        path: ['created_before'],
        message: 'created_before must be later than created_after',
      });
  });

interface Window {
  start: string | null;
  end: string | null;
  count: number;
}
interface AuditLog {
  id: number;
  created_at: string;
  [key: string]: unknown;
}
interface Page {
  audit_logs: AuditLog[];
  meta: { has_more: boolean };
  links: { next: string | null };
}

type Input = z.infer<typeof inputSchema>;
interface ExportState {
  folder: string;
  seen: Set<number>;
  windows: Window[];
  count: number;
  first: string | null;
  last: string | null;
}
interface WindowTask {
  window: Window;
  owned: Set<number>;
}
const TIMEOUT = /timeout/i;
const DAY_MS = 86_400_000;

const windowQuery = (input: Input, window: Window): QueryParams => {
  const query: QueryParams = {
    'page[size]': '100',
    sort: input.sort_order === 'asc' ? 'created_at' : '-created_at',
  };
  for (const key of ['source_type', 'source_id', 'action', 'actor_id'] as const)
    if (input[key] !== undefined) query[`filter[${key}]`] = String(input[key]);
  if (window.start && window.end) query['filter[created_at][]'] = [window.start, window.end];
  return query;
};

const appendRecords = async (
  state: ExportState,
  task: WindowTask,
  records: AuditLog[],
): Promise<void> => {
  const pageIds = new Set<number>();
  const rows = records.filter((row) => {
    if (state.seen.has(row.id) || pageIds.has(row.id)) return false;
    pageIds.add(row.id);
    return true;
  });
  await appendPage(state.folder, 'audit_logs.ndjson', rows);
  for (const row of rows) {
    state.seen.add(row.id);
    task.owned.add(row.id);
    state.count += 1;
    task.window.count += 1;
    if (state.first === null || Date.parse(row.created_at) < Date.parse(state.first))
      state.first = row.created_at;
    if (state.last === null || Date.parse(row.created_at) > Date.parse(state.last))
      state.last = row.created_at;
  }
};

const fetchPages = async (
  ctx: ToolContext,
  input: Input,
  state: ExportState,
  task: WindowTask,
): Promise<void> => {
  let next: { path: string; params: QueryParams } | undefined = {
    path: '/audit_logs',
    params: windowQuery(input, task.window),
  };
  const cursors = new Set<string>();
  while (next) {
    const cursor = JSON.stringify({
      path: next.path,
      params: Object.entries(next.params)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [key, typeof value === 'string' ? [value] : value]),
    });
    if (cursors.has(cursor)) throw new Error('Audit log pagination link repeated');
    cursors.add(cursor);
    // A fresh token per page: a long export can outlive an OAuth access token.
    // GET uses the client's existing retry policy before any window is split.
    const token = await ctx.getToken();
    const page: Page = await zendeskGet(ctx.subdomain, token, next.path, next.params);
    await appendRecords(state, task, page.audit_logs);
    next = nextCursor(page, ctx.subdomain);
  }
};

// The client deadline: a ZendeskNetworkError caused by a TimeoutError while
// fetching, or the bare TimeoutError when it expires while the body is read.
const isDeadlineFailure = (error: unknown): boolean => {
  if (error instanceof Error && error.name === 'TimeoutError') return true;
  if (!isZendeskNetworkError(error)) return false;
  const seen = new Set<unknown>();
  let cause: unknown = error.cause;
  while (cause instanceof Error && !seen.has(cause)) {
    if (cause.name === 'TimeoutError') return true;
    seen.add(cause);
    cause = cause.cause;
  }
  return false;
};

const canSplit = (error: unknown, window: Window): boolean =>
  window.start !== null &&
  window.end !== null &&
  Date.parse(window.end) - Date.parse(window.start) > DAY_MS &&
  (error instanceof ZendeskApiError
    ? error.status >= 500 ||
      error.status === 408 ||
      (error.status >= 400 &&
        error.status < 500 &&
        ![401, 403, 404, 429].includes(error.status) &&
        TIMEOUT.test(error.body))
    : isDeadlineFailure(error));

const splitTask = async (
  state: ExportState,
  task: WindowTask,
  sort: Input['sort_order'],
): Promise<WindowTask[]> => {
  const { window, owned } = task;
  const midpoint = new Date(
    Math.floor((Date.parse(String(window.start)) + Date.parse(String(window.end))) / 2),
  ).toISOString();
  const lower: WindowTask = {
    window: { start: window.start, end: midpoint, count: 0 },
    owned: new Set(),
  };
  const upper: WindowTask = {
    window: { start: midpoint, end: window.end, count: 0 },
    owned: new Set(),
  };
  // A later cursor page can fail after records were streamed. Redistribute
  // their counts without retaining record bodies or rewriting the export.
  if (owned.size > 0) {
    const lines = createInterface({
      input: createReadStream(snapshotFile(state.folder, 'audit_logs.ndjson')),
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    for await (const line of lines) {
      const row = JSON.parse(line) as AuditLog;
      if (!owned.has(row.id)) continue;
      const target = Date.parse(row.created_at) < Date.parse(midpoint) ? lower : upper;
      target.owned.add(row.id);
      target.window.count += 1;
    }
  }
  const halves = sort === 'asc' ? [lower, upper] : [upper, lower];
  state.windows.splice(state.windows.indexOf(window), 1, ...halves.map((half) => half.window));
  return halves;
};

const fetchWindows = async (ctx: ToolContext, input: Input, state: ExportState): Promise<void> => {
  const pending: WindowTask[] = state.windows.map((window) => ({
    window,
    owned: new Set<number>(),
  }));
  while (pending.length > 0) {
    const task = pending.shift();
    if (!task) break;
    try {
      await fetchPages(ctx, input, state, task);
    } catch (error) {
      if (!canSplit(error, task.window)) throw error;
      pending.unshift(...(await splitTask(state, task, input.sort_order)));
    }
  }
};

const calendarWindows = (start?: string, end?: string): Window[] => {
  if (!start || !end) return [{ start: null, end: null, count: 0 }];
  const windows: Window[] = [];
  let at = new Date(start);
  const until = new Date(end);
  while (at < until) {
    const boundary = new Date(at);
    boundary.setUTCDate(1);
    boundary.setUTCHours(0, 0, 0, 0);
    boundary.setUTCMonth(boundary.getUTCMonth() + 1);
    const next = boundary < until ? boundary : until;
    windows.push({ start: at.toISOString(), end: next.toISOString(), count: 0 });
    at = next;
  }
  return windows;
};

/** Cursor-only: preserve all repeated parameters and never send credentials outside the account API. */
const nextCursor = (
  page: Page,
  subdomain: string,
): { path: string; params: QueryParams } | undefined => {
  if (!page.meta.has_more) return undefined;
  if (!page.links.next) throw new Error('Audit log cursor response has_more without links.next');
  const url = new URL(page.links.next);
  const api = new URL(getBaseUrl(subdomain));
  if (url.origin !== api.origin || !url.pathname.startsWith(`${api.pathname}/`))
    throw new Error(
      `Refusing to follow a pagination link outside this account API: ${url.origin}${url.pathname}`,
    );
  const params: QueryParams = {};
  for (const key of new Set(url.searchParams.keys())) params[key] = url.searchParams.getAll(key);
  return { path: url.pathname.slice(api.pathname.length), params };
};

export const createAuditLogsTool = (ctx: ToolContext, exportDir: string): ToolDefinition => ({
  name: 'export_audit_logs',
  namespace: 'admin',
  readOnly: true,
  title: 'Export Zendesk Audit Logs',
  description:
    'Export account audit logs to a new local folder as NDJSON with a manifest and summary. ' +
    'Use it to investigate who changed account settings and when; use export_data for bulk operational data or export_account_config for current configuration. ' +
    'Reads Zendesk with GET only and writes a new timestamped local folder in the export directory, never reusing an earlier export. ' +
    'Requires an admin sign-in, Enterprise audit log access and a configured export directory (stdio only). ' +
    'Date ranges are fetched by UTC month and narrowed on server errors or timeouts; records are deduplicated by ID. ' +
    'Some source types, e.g. user_suspension, carry source_id: null; filter those by source_type and dates. ' +
    'Returns only the folder path, count, number of windows and first/last creation times; read the local files for records.',
  inputSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  handler: async (params) => {
    const input = inputSchema.parse(params);
    // Sign-in first: a call that still needs one must leave no empty folder behind.
    await ctx.getToken();
    const at = new Date();
    const { sort_order, ...rawFilters } = input;
    const filters = {
      ...rawFilters,
      ...(input.created_after
        ? {
            created_after: new Date(input.created_after).toISOString(),
            created_before: new Date(input.created_before ?? at).toISOString(),
          }
        : {}),
    };
    const windows = calendarWindows(filters.created_after, filters.created_before);
    if (sort_order === 'desc') windows.reverse();
    // Resolved first: a trailing slash would make lstat follow a symlinked last component.
    const root = resolve(exportDir);
    await safeDirectory(root, true);
    const folder = join(root, snapshotDirName(`${ctx.subdomain}-auditlogs`, at));
    await mkdir(folder, { mode: 0o700 });
    const state: ExportState = {
      folder,
      windows,
      seen: new Set(),
      count: 0,
      first: null,
      last: null,
    };
    const manifest = (complete: boolean, error?: string) => ({
      subdomain: ctx.subdomain,
      exported_at: at.toISOString(),
      endpoint: '/api/v2/audit_logs',
      filters,
      sort_order,
      windows,
      count: state.count,
      first_created_at: state.first,
      last_created_at: state.last,
      complete,
      ...(error === undefined ? {} : { error }),
    });
    try {
      await appendPage(folder, 'audit_logs.ndjson', []);
      await fetchWindows(ctx, input, state);
      await writeManifest(folder, manifest(true));
    } catch (error) {
      await writeManifest(
        folder,
        manifest(false, error instanceof Error ? error.message : String(error)),
      );
      throw error;
    }
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              folder,
              count: state.count,
              windows: windows.length,
              first_created_at: state.first,
              last_created_at: state.last,
            },
            null,
            2,
          ),
        },
      ],
    };
  },
});
