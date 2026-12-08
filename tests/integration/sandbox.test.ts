import { HttpResponse, http } from 'msw';
import { expect, it } from 'vitest';
import { mswServer } from '../setup';
import { makeConfig } from './harness';
import { stdioHarness } from './stdio-harness';

const API = 'https://testsubdomain.zendesk.com/api/v2';
it.each(['all', 'namespace', 'single'] as const)(
  'exposes sandbox tools and dispatches impersonated updates in %s mode',
  async (mode) => {
    let checks = 0;
    mswServer.use(
      http.get(`${API}/account`, () => {
        checks++;
        return HttpResponse.json({ account: { subdomain: 'testsubdomain', sandbox: true } });
      }),
      http.get(`${API}/users/2`, () => HttpResponse.json({ user: { role: 'end-user' } })),
      http.put(`${API}/requests/42`, async ({ request }) => {
        expect(request.headers.get('X-On-Behalf-Of')).toBe('2');
        expect(await request.json()).toEqual({ request: { comment: { body: 'Calibration' } } });
        return HttpResponse.json({ request: { id: 42, status: 'open' } });
      }),
    );
    const connection = await stdioHarness.connect(
      makeConfig({ mode, exportDir: '/tmp/calibration', impersonate: true }),
    );
    try {
      const name = {
        all: 'update_ticket_as_end_user',
        namespace: 'zendesk_admin',
        single: 'zendesk',
      }[mode];
      const listed = (await connection.client.listTools()).tools;
      expect(listed.find((entry) => entry.name === name)?.description).toContain('sandbox-only');
      expect(listed.find((entry) => entry.name === name)?.annotations?.readOnlyHint).toBe(false);
      if (mode === 'all') {
        expect(
          listed.find((entry) => entry.name === 'delete_sandbox_trigger')?.annotations
            ?.destructiveHint,
        ).toBe(true);
      }
      const invalid = await connection.client.callTool({
        name,
        arguments:
          mode === 'all'
            ? { ticket_id: 42, end_user_id: 2, comment: '   ', solved: true }
            : {
                operation: 'update_ticket_as_end_user',
                params: { ticket_id: 42, end_user_id: 2, comment: '   ', solved: true },
              },
      });
      expect(invalid.isError).toBe(true);
      expect(checks).toBe(0);
      const params = { ticket_id: 42, end_user_id: 2, comment: 'Calibration' };
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await connection.client.callTool({
          name,
          arguments: mode === 'all' ? params : { operation: 'update_ticket_as_end_user', params },
        });
        expect(response.isError).toBeFalsy();
        expect(
          JSON.parse(String((response.content as Array<{ text: string }>)[0]?.text)),
        ).toMatchInlineSnapshot(`
          {
            "id": 42,
            "status": "open",
          }
        `);
      }
      expect(checks).toBe(1);
    } finally {
      await connection.close();
    }
  },
);

it.each(['all', 'namespace', 'single'] as const)(
  'omits impersonation without opt-in and filters sandbox writes in read-only %s mode',
  async (mode) => {
    for (const readOnly of [false, true]) {
      const connection = await stdioHarness.connect(
        makeConfig({ mode, readOnly, exportDir: '/tmp/calibration' }),
      );
      try {
        const listed = (await connection.client.listTools()).tools;
        const surface = JSON.stringify(listed);
        expect(surface).not.toContain('update_ticket_as_end_user');
        for (const name of [
          'create_sandbox_trigger',
          'update_sandbox_trigger',
          'delete_sandbox_trigger',
          'set_sandbox_user_suspension',
        ]) {
          if (readOnly) expect(surface).not.toContain(name);
          else expect(surface).toContain(name);
        }
      } finally {
        await connection.close();
      }
    }
  },
);
