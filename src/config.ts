import { isAbsolute } from 'node:path';
import { type ParseArgsConfig, parseArgs } from 'node:util';
import * as z from 'zod/v4';
import { ADMIN_TOOL_NAMES } from './admin-tool-names';

export const ToolMode = z.enum(['single', 'namespace', 'all']);
export type ToolMode = z.infer<typeof ToolMode>;

export const LogLevel = z.enum(['debug', 'info', 'warn', 'error']);
export type LogLevel = z.infer<typeof LogLevel>;

export const Namespace = z.enum(['tickets', 'help_center', 'users', 'admin']);
export type Namespace = z.infer<typeof Namespace>;

export const Transport = z.enum(['stdio', 'http']);
export type Transport = z.infer<typeof Transport>;

// Any two leading separators, in either direction: Windows reads `\\host`,
// `//host`, `\/host` and `/\host` alike as a UNC share, and writing there would
// open an SMB connection to that host.
const NETWORK_PATH = /^[\\/]{2}/;

export const ConfigSchema = z.object({
  subdomain: z.string().min(1, 'ZENDESK_SUBDOMAIN is required'),
  oauthClientId: z.string().min(1),
  /**
   * Paired with `zendeskApiToken` to activate stdio's API-token (Basic auth)
   * escape hatch for headless/CI, where the OAuth browser flow cannot run.
   * Both must be set for the mode to activate — see the HTTP guard and the
   * auto-detection in `src/index.ts`. Never available over HTTP.
   * `docs/decisions/api-token-auth.md`.
   */
  zendeskEmail: z.string().optional(),
  zendeskApiToken: z.string().optional(),
  logLevel: LogLevel,
  mode: ToolMode,
  readOnly: z.boolean(),
  impersonate: z.boolean().default(false),
  namespaces: z.array(Namespace).optional(),
  tools: z.array(z.string()).optional(),
  /**
   * Whether to expose the Help Center structural context (the `instructions`
   * blob + the topology resource, default `zendesk-hc://topology`). On by
   * default; an operator
   * disables it server-wide with `--no-topology` (e.g. on a very large Help
   * Center, or when the context is unwanted). Only ever active when the
   * `help_center` namespace itself is active.
   */
  topology: z.boolean().default(true),
  /**
   * Whether to PRE-LIST the promoted ("featured") Help Center articles: the
   * `<scheme>://article/{id}` resource's `list` callback (which scans `/articles`
   * to enumerate the promoted set for `resources/list`) AND the
   * `list_promoted_articles` tool. On by default; an operator disables the
   * pre-listing with `--no-promoted-articles` (e.g. on a very large Help Center
   * where scanning is costly) so the server issues zero preloading requests. This
   * does NOT disable reading a known article by id (`<scheme>://article/{id}` stays
   * registered) — that is cheap and on-demand. Only ever active when the
   * `help_center` namespace itself is active.
   */
  promotedArticles: z.boolean().default(true),
  /**
   * URI scheme of the Help Center MCP resources (today the topology resource,
   * `<scheme>://topology`). Defaults to `zendesk-hc`; a deployer can brand it
   * (`--hc-resource-scheme wiki` / `HC_RESOURCE_SCHEME=wiki`). Strictly a bare
   * RFC 3986 scheme — clients parse resource URIs with WHATWG `URL`, so a
   * non-conformant scheme would surface as a broken resource at runtime;
   * reject it at config parse time instead. ASCII-only message, value not
   * echoed (same policy as parsePort below).
   */
  hcResourceScheme: z
    .string()
    .regex(/^[a-z][a-z0-9+.-]*$/, {
      message:
        'Invalid HC_RESOURCE_SCHEME / --hc-resource-scheme value. Expected a bare RFC 3986 scheme: a lowercase letter followed by lowercase letters, digits, "+", "-" or "." (no "://").',
      // Stop here on a format failure so the WHATWG-special refinement below
      // does not pile a misleading second message onto e.g. `Wiki`.
      abort: true,
    })
    // WHATWG "special" schemes (http, https, ws, wss, ftp, file) serialize
    // with a trailing slash (`new URL('http://x').toString()` === 'http://x/'),
    // so the SDK's read handler — which normalizes the requested URI through
    // `URL` before its exact-string registry lookup — would list the resource
    // but never find it on read. Require the actual URI to round-trip.
    .refine(
      (scheme) => {
        const uri = `${scheme}://topology`;
        try {
          return new URL(uri).toString() === uri;
        } catch {
          return false;
        }
      },
      {
        message:
          'Invalid HC_RESOURCE_SCHEME / --hc-resource-scheme value. WHATWG-special schemes (http, https, ws, wss, ftp, file) do not survive URL normalization and would make the resource unreadable; pick a custom scheme such as "wiki".',
      },
    )
    .default('zendesk-hc'),
  /**
   * Dev-only (stdio): expose the `reload_tools` tool, which re-imports the tool
   * modules from source and re-registers them on the live session on demand, so
   * tool code edited during a dev cycle takes effect without a restart. CLI-only
   * and off by default — it has no place in a deployed server. Fuller notes in
   * the "Dev mode" section of docs/configuration.md.
   */
  dev: z.boolean().default(false),
  transport: Transport,
  host: z.string().min(1),
  port: z.number().int().min(0).max(65535),
  publicUrl: z.string().url().optional(),
  /**
   * Additional browser origins allowed by CORS in HTTP mode. The default
   * allowlist (the major web MCP clients + localhost-any-port for dev) is
   * always applied; this list extends it. Native MCP clients (Claude
   * Desktop, Claude Code CLI, Cursor, VS Code, Zed…) are unaffected
   * because they send no Origin header.
   */
  corsOrigins: z
    .array(
      z
        .string()
        .url()
        // Browsers send `Origin` with no trailing slash or path, and the CORS
        // allowlist matches by strict equality. Normalize the configured value
        // to its origin so `https://app.example.com/` (natural when
        // copy-pasting a URL) still matches at runtime.
        .transform((value) => new URL(value).origin)
        .refine((origin) => origin !== 'null', {
          message: 'CORS origin must be an http(s) URL with a host',
        }),
    )
    .default([]),
  callbackPort: z.number().int().min(1).max(65535).optional(),
  /**
   * Where `export_account_config` writes its snapshots; the admin namespace
   * exists only when this is set. It is the operator's choice, never the
   * model's: the tool takes no path, so a prompt cannot steer where files land.
   * stdio only (refused at boot over HTTP, see loadConfig).
   */
  exportDir: z
    .string()
    .refine((dir) => isAbsolute(dir) && !NETWORK_PATH.test(dir), {
      message:
        'The export directory must be an absolute local path (--export-dir / ZENDESK_EXPORT_DIR), not a relative path or a network share.',
    })
    .optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

interface CliResult {
  // Explicitly `| undefined` so the parser can assign the first positional
  // unconditionally: `exactOptionalPropertyTypes` would otherwise force a guard
  // that reads as behaviour but only ever satisfies the type checker.
  subdomain?: string | undefined;
  mode?: string;
  readOnly?: boolean;
  impersonate?: boolean;
  namespaces?: string[];
  tools?: string[];
  topology?: boolean;
  promotedArticles?: boolean;
  hcResourceScheme?: string;
  dev?: boolean;
  logLevel?: string;
  transport?: string;
  host?: string;
  port?: number;
  publicUrl?: string;
  corsOrigins?: string[];
  callbackPort?: number;
  exportDir?: string;
}

// Number.parseInt('8080abc', 10) === 8080 — silently accepts a numeric
// prefix. Validate strictly so malformed values fail loudly instead. Range
// checks (0 vs 1 minimum etc.) stay in ConfigSchema, the single authority.
//
// The error intentionally does NOT echo the offending value: when `label`
// names a variable CodeQL's heuristics treat as sensitive (anything with
// "OAUTH" / "TOKEN" / etc. in the name, like ZENDESK_OAUTH_CALLBACK_PORT),
// reflecting `raw` into a thrown Error.message that bubbles up to the
// `console.error('Fatal error:', error)` in src/index.ts gets flagged as
// `js/clear-text-logging`. The label alone tells the operator which knob is
// wrong; they can re-read their env / CLI to see what they actually set.
const DIGITS_ONLY = /^\d+$/;

const parsePort = (raw: string, label: string): number => {
  if (!DIGITS_ONLY.test(raw)) {
    throw new Error(`Invalid ${label} value. Expected an integer 0-65535.`);
  }
  return Number(raw);
};

const parsePortEnv = (raw: string | undefined, label: string): number | undefined =>
  raw === undefined ? undefined : parsePort(raw, label);

// An empty environment variable is a misconfiguration, not "unset": `FOO=` in a
// compose file, and `FOO="$BAR"` with BAR unset, both reach us as ''. Applying
// the default there boots a server whose config silently disagrees with the
// deployment's intent, so fail naming the variable instead (issue #174). The
// value is not echoed, same policy as parsePort above.
//
// Deliberately not applied to CORS_ORIGIN: that one is a comma-separated *list*,
// where `CORS_ORIGIN=` legitimately means "no extra origins" on top of the
// built-in allowlist. Empty single-value variable is an error; empty list
// variable is an empty list.
//
// Reached through `??`, so it only fires for a variable that is actually
// consulted: a CLI flag wins over the env by contract, and the variable it
// shadows is dead config rather than a misconfiguration worth refusing to boot
// over (`--port 8080` next to a stray `PORT=` in a compose file is normal).
const requireNonEmptyEnv = (name: string): string | undefined => {
  const raw = process.env[name];
  if (raw === '') {
    throw new Error(`Empty ${name}. Set it to a value, or unset it entirely.`);
  }
  return raw;
};

// The whole CLI surface as one declarative table. `parseArgs` derives from it the
// rejection of an unknown flag, of a value-taking flag left at the end of argv,
// of a flag whose value is another dash-leading token, and of a value handed to a
// standalone flag — so those guarantees cannot drift per-flag the way the
// previous branch-per-flag chain could. Adding a flag is one entry here.
const CLI_OPTIONS = {
  mode: { type: 'string' },
  namespace: { type: 'string', multiple: true },
  tool: { type: 'string', multiple: true },
  'log-level': { type: 'string' },
  'hc-resource-scheme': { type: 'string' },
  transport: { type: 'string' },
  host: { type: 'string' },
  port: { type: 'string' },
  'public-url': { type: 'string' },
  'cors-origin': { type: 'string', multiple: true },
  'callback-port': { type: 'string' },
  'export-dir': { type: 'string' },
  'read-only': { type: 'boolean' },
  impersonate: { type: 'boolean' },
  'no-topology': { type: 'boolean' },
  'no-promoted-articles': { type: 'boolean' },
  dev: { type: 'boolean' },
} as const satisfies ParseArgsConfig['options'];

// The value-taking subset, spelled as they appear on the command line. Exported
// so scripts/mcp-live.ts can tell `all` in `--mode all` from a positional
// subdomain without maintaining its own copy of the list.
export const VALUE_FLAG_NAMES: ReadonlySet<string> = new Set(
  Object.entries(CLI_OPTIONS)
    .filter(([, spec]) => spec.type === 'string')
    .map(([name]) => `--${name}`),
);

// Which CliResult field each flag feeds, for the ones whose value passes through
// untouched. `--port` / `--callback-port` are handled separately because they go
// through parsePort, and the standalone flags below carry no value at all.
const FIELD_BY_FLAG = new Map<string, keyof CliResult>([
  ['mode', 'mode'],
  ['namespace', 'namespaces'],
  ['tool', 'tools'],
  ['log-level', 'logLevel'],
  ['hc-resource-scheme', 'hcResourceScheme'],
  ['transport', 'transport'],
  ['host', 'host'],
  ['public-url', 'publicUrl'],
  ['cors-origin', 'corsOrigins'],
  ['export-dir', 'exportDir'],
]);

// Standalone flags set a fixed value, which is why they cannot go through
// FIELD_BY_FLAG: `--no-topology` being present means `topology: false`.
const STANDALONE_EFFECTS = new Map<string, Partial<CliResult>>([
  ['read-only', { readOnly: true }],
  ['impersonate', { impersonate: true }],
  ['no-topology', { topology: false }],
  ['no-promoted-articles', { promotedArticles: false }],
  ['dev', { dev: true }],
]);

const parseCliArgs = (args: string[]): CliResult => {
  // `strict` (the default) is what makes a malformed invocation fail at startup.
  // Node's messages already name the offending flag and never echo the value
  // after an `=`, so they are surfaced as-is rather than re-wrapped.
  const { values, positionals } = parseArgs({
    args,
    options: CLI_OPTIONS,
    allowPositionals: true,
  });

  // A second positional is always a mistake, and dropping it silently is the
  // exact failure this module refuses to commit elsewhere: `--namespace tickets
  // help_center mycompany` would take `help_center` as the subdomain and discard
  // `mycompany`, reaching the wrong Zendesk tenant with a narrowed tool surface
  // and no diagnostic at all. Counted, never echoed (same policy as parsePort).
  if (positionals.length > 1) {
    throw new Error(
      `Expected one positional argument (the subdomain), got ${positionals.length}. ` +
        'A repeatable flag has to be repeated (--namespace tickets --namespace ' +
        'help_center); it does not take a space-separated list.',
    );
  }

  // Built up locally and returned once: `parseCliArgs` stays a pure function of
  // its argv, and the accumulator never escapes. A `reduce` spreading `acc` per
  // flag would read as more immutable but is what `noAccumulatingSpread`
  // (enabled in biome.json) rejects, for its O(n^2) copying.
  const result: CliResult = { subdomain: positionals[0] };

  // parseArgs only reports flags that were actually passed, so iterating its
  // output visits exactly the operator's invocation.
  for (const [flag, value] of Object.entries(values)) {
    // The one shape parseArgs accepts: an empty value, from `--mode ""` or
    // `--mode=`. That is exactly what a shell hands over for an unset variable,
    // and it used to be dropped and then consumed as the positional subdomain,
    // so startup failed with a misleading `ZENDESK_SUBDOMAIN is required`.
    if (Array.isArray(value) ? value.includes('') : value === '') {
      throw new Error(`Empty value for --${flag}. Provide a value, or omit the flag.`);
    }

    const effect = STANDALONE_EFFECTS.get(flag);
    if (effect) {
      Object.assign(result, effect);
      continue;
    }

    const field = FIELD_BY_FLAG.get(flag);
    if (field) Object.assign(result, { [field]: value });
  }

  // Ports last, so an empty value is rejected above before parsePort sees it.
  if (values.port !== undefined) result.port = parsePort(values.port, '--port');
  if (values['callback-port'] !== undefined) {
    result.callbackPort = parsePort(values['callback-port'], '--callback-port');
  }

  return result;
};

interface TransportSettings {
  transport: string;
  host: string;
  port: number;
  publicUrl: string | undefined;
  corsOrigins: string[];
}

// The five HTTP-transport knobs, resolved together because they share one
// precedence rule (CLI flag > env var > built-in default) and one audience —
// they are the surface documented in docs/http-deployment.md. stdio ignores all
// of them.
const resolveTransportSettings = (cli: CliResult): TransportSettings => {
  // CORS allowlist extension: CLI flags first, then comma-separated env var.
  // The defaults (major web MCP clients + localhost-any-port) are baked into
  // the HTTP transport — this list ADDS to them, never replaces them.
  // Read directly, not through requireNonEmptyEnv: as a list variable, an empty
  // CORS_ORIGIN means "no extra origins" rather than a misconfiguration.
  const corsFromEnv = (process.env['CORS_ORIGIN'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  return {
    transport: cli.transport ?? requireNonEmptyEnv('TRANSPORT') ?? 'stdio',
    host: cli.host ?? requireNonEmptyEnv('HOST') ?? '0.0.0.0',
    port: cli.port ?? parsePortEnv(requireNonEmptyEnv('PORT'), 'PORT') ?? 3000,
    publicUrl: cli.publicUrl ?? requireNonEmptyEnv('PUBLIC_URL'),
    corsOrigins: [...(cli.corsOrigins ?? []), ...corsFromEnv],
  };
};

// What, if anything, in the invocation asks for the account export by name.
const exportAskedFor = (cli: CliResult): string | undefined => {
  if (cli.namespaces?.includes('admin')) return 'The admin namespace';
  return cli.tools?.find((name) => ADMIN_TOOL_NAMES.includes(name));
};

// The export writes files where the server runs: over HTTP that is the server
// host, not the caller's machine, and every remote caller would write there.
// Asking for the export without a directory is refused too: the admin namespace
// would silently come up empty, and so would a server filtered down to it.
const resolveExportDir = (cli: CliResult, transport: string): string | undefined => {
  const exportDir = cli.exportDir ?? requireNonEmptyEnv('ZENDESK_EXPORT_DIR');
  const asked = exportAskedFor(cli);
  // Checked first, so an HTTP operator is never told to set the very directory
  // HTTP refuses next.
  if (transport === 'http' && (exportDir !== undefined || asked)) {
    throw new Error(
      'The account export (--export-dir / ZENDESK_EXPORT_DIR, the admin namespace) is stdio only: over HTTP the files would be written on the server host. Leave it out in HTTP mode.',
    );
  }
  if (asked && exportDir === undefined) {
    throw new Error(
      `${asked} needs an export directory: set --export-dir (or ZENDESK_EXPORT_DIR) to an absolute local path.`,
    );
  }
  return exportDir;
};

const resolveImpersonate = (cli: CliResult, transport: string, apiTokenAuth: boolean): boolean => {
  const impersonate = cli.impersonate ?? process.env['ZENDESK_IMPERSONATE'] === 'true';
  if (impersonate && cli.readOnly) {
    throw new Error('--impersonate cannot be used with --read-only.');
  }
  if (impersonate && transport === 'http') {
    throw new Error('--impersonate is stdio only; it cannot be used with --transport http.');
  }
  if (impersonate && apiTokenAuth) {
    throw new Error('--impersonate requires OAuth; unset ZENDESK_EMAIL and ZENDESK_API_TOKEN.');
  }
  return impersonate;
};

export const loadConfig = (argv: string[] = process.argv.slice(2)): Config => {
  const cli = parseCliArgs(argv);

  const subdomain = cli.subdomain ?? requireNonEmptyEnv('ZENDESK_SUBDOMAIN') ?? '';
  // No empty-subdomain special case: a missing subdomain already fails the
  // schema on its own, and derived-but-unused `_zendesk` here keeps that report
  // down to the one issue the operator can act on.
  const oauthClientId = requireNonEmptyEnv('ZENDESK_OAUTH_CLIENT_ID') ?? `${subdomain}_zendesk`;
  const zendeskEmail = requireNonEmptyEnv('ZENDESK_EMAIL');
  const zendeskApiToken = requireNonEmptyEnv('ZENDESK_API_TOKEN');

  const mode = cli.tools?.length ? 'all' : (cli.mode ?? 'namespace');

  const callbackPort =
    cli.callbackPort ??
    parsePortEnv(requireNonEmptyEnv('ZENDESK_OAUTH_CALLBACK_PORT'), 'ZENDESK_OAUTH_CALLBACK_PORT');

  // Unset leaves this undefined so the schema default (`zendesk-hc`) applies;
  // empty is rejected by requireNonEmptyEnv. Format is schema-validated.
  const hcResourceScheme = cli.hcResourceScheme ?? requireNonEmptyEnv('HC_RESOURCE_SCHEME');

  const transportSettings = resolveTransportSettings(cli);

  // API-token auth (ZENDESK_EMAIL + ZENDESK_API_TOKEN, Basic auth) is a
  // stdio-only escape hatch for headless/CI contexts where the OAuth browser
  // flow cannot run. Refused only when BOTH are set in HTTP mode — a shared
  // static credential would expose every caller to the issuing user's rights.
  // A stray single variable is harmless and falls back to OAuth (see
  // buildStdioTokenSource in src/index.ts); rejecting it would surprise an
  // operator who left one behind while intending OAuth.
  if (transportSettings.transport === 'http' && zendeskEmail && zendeskApiToken) {
    throw new Error(
      'API token authentication (ZENDESK_EMAIL + ZENDESK_API_TOKEN) is not supported in HTTP mode. ' +
        'HTTP mode requires per-user OAuth 2.1 PKCE - unset these variables and configure your ' +
        'MCP client to perform the OAuth flow against Zendesk.',
    );
  }

  const impersonate = resolveImpersonate(
    cli,
    transportSettings.transport,
    Boolean(zendeskEmail && zendeskApiToken),
  );
  const exportDir = resolveExportDir(cli, transportSettings.transport);

  return ConfigSchema.parse({
    subdomain,
    oauthClientId,
    zendeskEmail,
    zendeskApiToken,
    logLevel: cli.logLevel ?? requireNonEmptyEnv('LOG_LEVEL') ?? 'info',
    mode,
    readOnly: cli.readOnly ?? false,
    impersonate,
    namespaces: cli.namespaces,
    tools: cli.tools,
    topology: cli.topology ?? true,
    promotedArticles: cli.promotedArticles ?? true,
    hcResourceScheme,
    dev: cli.dev ?? false,
    callbackPort,
    exportDir,
    ...transportSettings,
  });
};

/**
 * The server's configuration. `login` and the export CLIs read `loadConfig`
 * directly: `login --impersonate` signs in without an export directory, but a
 * server started with the grant and no export directory would hold it for no
 * tool (`update_ticket_as_end_user` is an admin tool).
 */
export const loadServerConfig = (argv?: string[]): Config => {
  const config = loadConfig(argv);
  if (config.impersonate && !config.exportDir) {
    throw new Error(
      '--impersonate needs an export directory: set --export-dir (or ZENDESK_EXPORT_DIR) to an absolute local path.',
    );
  }
  return config;
};
