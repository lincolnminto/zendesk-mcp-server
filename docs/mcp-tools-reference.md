# MCP tools reference: Zendesk MCP Server

The complete tool-by-tool reference for the [Zendesk MCP Server](../README.md),
grouped by namespace. Each tool is exposed according to the active `--mode`
(`all` exposes every tool individually; `namespace` and `single` wrap them in
proxies). See [Tool surface](../README.md#tool-surface) in the README for how
modes and the `--namespace` / `--tool` filters shape the surface.

The **Mode** column marks each tool as `read` or `write`; `--read-only` filters
out every `write` tool before the proxies are built.

<details>
<summary><strong>Tickets</strong></summary>

| Tool | Description | Mode |
|------|-------------|------|
| `get_ticket` | Retrieve a ticket by ID with optional comments and its live SLA state (resolved via a scoped search); the thread comes back whole, so reach for `list_ticket_comments` on a long one | read |
| `list_ticket_comments` | Read a ticket's conversation (public replies and internal notes, full bodies) newest-first and cursor-paginated, with comment ids and authors resolved to names — the paged alternative to `get_ticket(include_comments=true)` on a long thread | read |
| `get_ticket_history` | Read a ticket's change history (audit trail) as a chronological, oldest-first timeline of who changed what and when: field changes as before → after with actor names, comment presence (not bodies), system noise filtered; cursor-paginated | read |
| `get_ticket_attachments` | Download ticket attachments. Images are delivered as native multimodal content for the client's own model to analyze; oversize/over-limit images and non-images come back as text references | read |
| `search_tickets` | Search tickets using Zendesk query syntax, with per-result SLA state | read |
| `list_tickets` | List tickets with cursor-based pagination | read |
| `get_linked_incidents` | Get incidents linked to a problem ticket | read |
| `get_ticket_relations` | List the tickets a ticket is linked to: the closed ticket it follows up, the follow-ups created from it, an incident's problem ticket (and, for a problem, a pointer to `get_linked_incidents`) | read |
| `list_sla_policies` | List SLA policies with filter conditions and per-priority targets (requires an admin token, or a custom role with the SLA-management permission) | read |
| `list_ticket_fields` | List ticket field definitions (system + custom) with ids, types, and dropdown/multiselect option values, to resolve `custom_fields` ids and accepted values for create_ticket / update_ticket | read |
| `list_views` | List the agent's active views (saved ticket queues) with best-effort (cached, may show "(count updating)") ticket counts, to see where the workload sits before opening a queue | read |
| `get_view_tickets` | Read the tickets inside a view (by title or id) in the view's own configured sort order, cursor-paginated (no live SLA block; use search_tickets for that) | read |
| `list_macros` | List the active macros available to the authenticated user, with each macro's id, title, scope, and ordered actions | read |
| `create_ticket` | Create a new ticket with subject, description, priority, tags... | write |
| `update_ticket` | Update ticket status, priority, assignee, tags, custom fields | write |
| `add_private_note` | Add an internal note (not visible to requester), optionally with file attachments: base64 in `attachments`, or files the server reads from disk by absolute path in `attachment_paths` (stdio only; every path is checked before anything is uploaded or posted) | write |
| `add_public_comment` | Add a public comment (visible to requester), optionally with file attachments, as base64 or as `attachment_paths` (same rules as `add_private_note`) | write |
| `manage_tags` | Add or remove tags on a ticket | write |
| `preview_macro_diff` | Preview a macro's changes to a ticket as a before → after diff (only changed fields + reply), without saving; commit via update_ticket / add_public_comment / add_private_note | write |

</details>

<details>
<summary><strong>Help Center</strong></summary>

| Tool | Description | Mode |
|------|-------------|------|
| `search_articles` | Full-text search across Help Center articles | read |
| `get_article` | Retrieve article by ID with full HTML body | read |
| `get_article_outline` | Compact outline of an article (sections + available translations) | read |
| `get_article_section` | Retrieve a single section (html or markdown) | read |
| `list_categories` | List all Help Center categories | read |
| `list_sections` | List sections, optionally filtered by category | read |
| `list_articles` | List articles with sorting and translation info | read |
| `list_promoted_articles` | List the promoted ("featured") articles (scans + filters client-side, page-capped) | read |
| `list_article_translations` | List available translations for an article | read |
| `list_section_translations` | List a section's translations with their draft state, telling an untranslated section apart from an unpublished one | read |
| `list_category_translations` | List a category's translations with their draft state, telling an untranslated category apart from an unpublished one | read |
| `find_translation_gaps` | Audit a locale across every category **and** every section, reporting each one that has no translation or only an unpublished draft; scope it to one category with `category_id` (two listings, covering up to 100 categories and 100 sections; a larger tree is flagged as first-page-only) | read |
| `list_article_attachments` | List attachments on an article | read |
| `list_permission_groups` | List Guide permission groups (needed to create articles; requires Guide-admin / Help Center manager rights) | read |
| `list_content_tags` | List Guide content tags (end-user visible), cursor-paginated with name-prefix filter and sort | read |
| `list_labels` | List article labels (search ranking, not user-visible) | read |
| `list_user_segments` | List user segments (article visibility; requires Guide-admin / Help Center manager rights) | read |
| `compare_translations` | Compare two locales of an article: target freshness (from updated_at), Zendesk `outdated` flag, structural verdict, and per-section presence status (word counts informational) | read |
| `create_article` | Create a new article in a section | write |
| `update_article` | Update article metadata (draft, promoted, labels, tags, visibility, section, sort position) | write |
| `reorder_article` | Move an article within its section (top/bottom/before/after), breaking position ties deterministically | write |
| `archive_article` | Archive (soft-delete) an article; recoverable only via the Guide admin UI | write |
| `create_article_translation` | Create a translation for an article | write |
| `update_article_translation` | Update an article's translation (full body) | write |
| `set_section_translation` | Create or publish a section's translation in one locale (creates when absent, updates otherwise; only the fields passed are written) | write |
| `set_category_translation` | Create or publish a category's translation in one locale (creates when absent, updates otherwise; only the fields passed are written) | write |
| `update_article_section` | Replace a single section of an article | write |
| `create_content_tag` | Create a new Guide content tag | write |
| `create_article_attachment` | Upload a file to a Help Center article (returns the created attachment) | write |

</details>

<details>
<summary><strong>Users & Organizations</strong></summary>

| Tool | Description | Mode |
|------|-------------|------|
| `get_current_user` | Get the authenticated user (verify identity) | read |
| `search_users` | Search users by name, email, or query syntax | read |
| `get_user` | Retrieve a user by ID | read |
| `get_organization` | Retrieve an organization by ID | read |
| `list_organizations` | List all organizations with pagination | read |

</details>

<details>
<summary><strong>Search</strong></summary>

| Tool | Description | Mode |
|------|-------------|------|
| `search` | Unified search across tickets, users, and organizations | read |

</details>

<details>
<summary><strong>Admin</strong></summary>

Every admin tool requires `--export-dir` (or `ZENDESK_EXPORT_DIR`) and stdio.
Selecting `--namespace admin` or any admin tool with `--tool` without that
configuration is refused at startup. Server `--impersonate` also requires the
export directory; `login <subdomain> --impersonate` can run without it, but refuses
a grant lacking `impersonate` and preserves the previous token.

| Tool | Description | Mode |
|------|-------------|------|
| `export_account_config` | Export the account's admin configuration (business rules, forms, fields, statuses and which statuses each form offers, SLAs, schedules with their holidays, groups, roles, brands, webhooks, routing attributes with their values, custom objects with their fields, settings and more) as raw Zendesk JSON, one file per resource, into a new timestamped local folder, plus a `manifest.json`; macros include `usage_7d` and `usage_30d` on supported plans. A resource the account cannot read (403) or that is not available on it (404) is skipped, not fatal. Reads only from Zendesk, so `--read-only` keeps it; it writes local files (`readOnlyHint: false`) but never overwrites a previous export. Opt-in: registered only when the server has an export directory ([`--export-dir`](configuration.md#zendesk_export_dir), stdio only); needs an admin sign-in | read |
| `export_data` | Start a resumable bulk data snapshot (tickets including AI agents, users, organizations, events, memberships, ratings, custom object records, side conversations and configuration) in the background; returns the local folder and manifest progress immediately. Calls while running report the same job. Supports `since`, selected `streams` and `resume`; attachment metadata only. Custom object records always export in full; incremental side conversation events also export their referenced conversations. Both streams are enabled by default; unavailable streams are skipped. Reads only Zendesk, writes local NDJSON with atomic checkpoints, and is retained on `--read-only` servers (`readOnlyHint: false`). Opt-in with `--export-dir`, stdio only; needs an admin sign-in. See [bulk export](configuration.md#bulk-data-export-export-data) | read |
| `record_goldens` | Record live golden observations of shared views, macro previews, SLAs/audits and search against an `export_data` snapshot in the background. Requires `data_snapshot`; supports selected `stages` and `resume`. Returns the local folder and manifest progress; shares the running job with `export_data`. GET-only in Zendesk, writes local files (`readOnlyHint: false`), retained on `--read-only`. Opt-in with `--export-dir`, stdio only; needs an admin sign-in. See [golden observations](configuration.md#golden-observations-record-goldens) | read |
| `list_api_tokens` | List every page of account API token metadata: `id`, `description`, `active`, `created_at`, `updated_at` and `last_used` (null if never used). Excludes both full and truncated token values; changes nothing in Zendesk or on disk and works with `--read-only` (`readOnlyHint: true`). Requires an admin or an agent with Manage APIs permission. Registered with the admin namespace via `--export-dir` (stdio only). The [official API contract](https://developer.zendesk.com/zendesk/oas.yaml) marks this endpoint deprecated, with removal scheduled for April 30, 2027 | read |
| `export_audit_logs` | Export account audit history to `audit_logs.ndjson` and `manifest.json` in a new timestamped local folder. Supports source type/ID, action, actor and creation-time filters; date ranges use UTC month windows, cursor pagination and automatic bisection on server errors or timeouts, with ID deduplication. Returns only the folder, count, window count and first/last creation times. GET-only in Zendesk, retained with `--read-only`, writes local files (`readOnlyHint: false`). Opt-in with `--export-dir` (stdio only); requires an admin sign-in and Enterprise audit log access. See [audit log export](configuration.md#audit-log-export-export-audit-logs) | read |
| `create_sandbox_trigger` | Create a sandbox-only ticket trigger, active by default, returning id, title, active, position and category_id. Active rules can modify tickets and send notifications. Refused outside the configured sandbox; opt-in admin namespace via `--export-dir` (stdio only) | write |
| `update_sandbox_trigger` | Update supplied fields of a sandbox-only trigger; conditions/actions replace their whole sets. Returns id, title, active, position and category_id. Changes rule behavior; refused outside the configured sandbox | write |
| `delete_sandbox_trigger` | Permanently delete a sandbox-only trigger; returns its ID and deletion confirmation. Refused outside the configured sandbox | write |
| `set_sandbox_user_suspension` | Suspend or unsuspend a sandbox-only user; refuses changes to the signed-in user. Returns id, role and suspended; refused outside the configured sandbox | write |
| `update_ticket_as_end_user` | Post a public reply and/or solve a sandbox ticket through the Requests API using the server's admin OAuth credential and `X-On-Behalf-Of`. Checks end-user role and returns ticket id and request status. Requires the additional `--impersonate` opt-in and a verified end-user profile; refused outside the configured sandbox. See [sandbox calibration](configuration.md#sandbox-calibration-tools) | write |

</details>

---

← Back to the [README](../README.md).
