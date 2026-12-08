import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { makeConfig } from './harness';
import { stdioHarness } from './stdio-harness';

it.each(['all', 'namespace', 'single'] as const)(
  'exports audit logs through a read-only server in %s mode',
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), 'audit-mcp-'));
    const connected = await stdioHarness.connect(
      makeConfig({ mode, readOnly: true, exportDir: root }),
    );
    try {
      const name = { all: 'export_audit_logs', namespace: 'zendesk_admin', single: 'zendesk' }[
        mode
      ];
      const listed = (await connected.client.listTools()).tools.find((tool) => tool.name === name);
      expect(listed?.description).toContain('Export account audit logs');
      expect(listed?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      });
      for (const params of [{ source_id: 1 }, { source_type: '' }]) {
        const invalid = await connected.client.callTool({
          name,
          arguments: mode === 'all' ? params : { operation: 'export_audit_logs', params },
        });
        expect(invalid.isError).toBe(true);
      }
      const result = await connected.client.callTool({
        name,
        arguments: mode === 'all' ? {} : { operation: 'export_audit_logs', params: {} },
      });
      expect(result.isError).toBeFalsy();
      const text = String((result.content as Array<{ text: string }>)[0]?.text);
      expect(text).not.toContain('Synthetic suspension');
      expect(text).not.toContain('source_id');
      const summary = JSON.parse(text);
      expect(summary).toMatchObject({
        count: 1,
        windows: 1,
        first_created_at: '2026-01-15T00:00:00Z',
        last_created_at: '2026-01-15T00:00:00Z',
      });
      const manifest = JSON.parse(await readFile(join(summary.folder, 'manifest.json'), 'utf8'));
      expect(manifest.complete).toBe(true);
      expect(await readFile(join(summary.folder, 'audit_logs.ndjson'), 'utf8')).toContain(
        'Synthetic suspension',
      );
    } finally {
      await connected.close();
    }
  },
);
