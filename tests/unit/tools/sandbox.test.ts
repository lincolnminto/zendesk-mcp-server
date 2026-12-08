import { HttpResponse, http } from 'msw';
import { describe, expect, it } from 'vitest';
import { createAdminTools } from '../../../src/tools/admin';
import type { ToolContext } from '../../../src/tools/definitions';
import { mswServer } from '../../setup';

const API = 'https://testsubdomain.zendesk.com/api/v2';
const context = (): ToolContext => ({
  subdomain: 'testsubdomain',
  getToken: () => 'sandbox-token',
  exportDir: '/tmp/sandbox-exports',
});
const tool = (ctx: ToolContext, name: string) => {
  const found = createAdminTools(ctx).find((entry) => entry.name === name);
  if (!found) throw new Error(`Missing tool: ${name}`);
  return found;
};
const createParams = {
  title: 'Calibration',
  conditions: { all: [{ field: 'status', operator: 'is', value: 'open' }] },
  actions: [{ field: 'priority', value: 'high' }],
};

describe('sandbox calibration tools', () => {
  it('checks the account once per context and creates triggers with active defaulting to true', async () => {
    let checks = 0;
    let writes = 0;
    mswServer.use(
      http.get(`${API}/account`, () => {
        checks++;
        return HttpResponse.json({ account: { subdomain: 'testsubdomain', sandbox: true } });
      }),
      http.post(`${API}/triggers`, async ({ request }) => {
        writes++;
        expect(request.headers.get('Authorization')).toBe('Bearer sandbox-token');
        expect(await request.json()).toEqual({ trigger: { ...createParams, active: true } });
        return HttpResponse.json({
          trigger: {
            id: 42,
            title: 'Calibration',
            active: true,
            position: 3,
            category_id: '7',
            ignored: true,
          },
        });
      }),
    );
    const ctx = context();
    const create = tool(ctx, 'create_sandbox_trigger');
    const result = await create.handler(create.inputSchema.parse(createParams));
    expect(JSON.parse(String(result.content[0]?.text))).toMatchInlineSnapshot(`
      {
        "active": true,
        "category_id": "7",
        "id": 42,
        "position": 3,
        "title": "Calibration",
      }
    `);
    await tool(ctx, 'create_sandbox_trigger').handler(create.inputSchema.parse(createParams));
    expect(checks).toBe(1);
    expect(writes).toBe(2);
  });
});

describe('sandbox write protection', () => {
  it.each([
    { sandbox: false, subdomain: 'testsubdomain' },
    { sandbox: true, subdomain: 'another-sandbox' },
    { sandbox: 'true', subdomain: 'testsubdomain' },
    {},
    null,
  ])('fails closed for account %j and does not cache the refusal', async (account) => {
    let checks = 0;
    let writes = 0;
    mswServer.use(
      http.get(`${API}/account`, () => {
        checks++;
        return HttpResponse.json({ account });
      }),
      http.post(`${API}/triggers`, () => {
        writes++;
        return HttpResponse.json({});
      }),
    );
    const create = tool(context(), 'create_sandbox_trigger');
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(create.handler(createParams)).rejects.toThrow(
        'Refused: testsubdomain is not a Zendesk sandbox account; sandbox tools only write to sandboxes.',
      );
    }
    expect(checks).toBe(2);
    expect(writes).toBe(0);
  });

  it.each([401, 403, 500])(
    'passes account HTTP %i through without writing or caching failure',
    async (status) => {
      let checks = 0;
      let writes = 0;
      mswServer.use(
        http.get(`${API}/account`, () => {
          checks++;
          return HttpResponse.json({}, { status, headers: { 'Retry-After': '0' } });
        }),
        http.post(`${API}/triggers`, () => {
          writes++;
          return HttpResponse.json({});
        }),
      );
      const create = tool(context(), 'create_sandbox_trigger');
      await expect(create.handler(createParams)).rejects.toMatchObject({
        name: 'ZendeskApiError',
        status,
      });
      const firstChecks = checks;
      await expect(create.handler(createParams)).rejects.toMatchObject({ status });
      expect(checks).toBeGreaterThan(firstChecks);
      expect(writes).toBe(0);
    },
  );

  it('does not share a successful check between contexts', async () => {
    let checks = 0;
    mswServer.use(
      http.get(`${API}/account`, () => {
        checks++;
        return HttpResponse.json({ account: { subdomain: 'testsubdomain', sandbox: true } });
      }),
      http.post(`${API}/triggers`, () => HttpResponse.json({ trigger: { id: 1 } })),
    );
    await tool(context(), 'create_sandbox_trigger').handler(createParams);
    await tool(context(), 'create_sandbox_trigger').handler(createParams);
    expect(checks).toBe(2);
  });
});

describe('sandbox mutations', () => {
  const allowSandbox = () =>
    mswServer.use(
      http.get(`${API}/account`, () =>
        HttpResponse.json({ account: { subdomain: 'testsubdomain', sandbox: true } }),
      ),
    );

  it('preserves active: false when creating a trigger', async () => {
    allowSandbox();
    let writes = 0;
    mswServer.use(
      http.post(`${API}/triggers`, async ({ request }) => {
        writes++;
        expect(await request.json()).toEqual({ trigger: { ...createParams, active: false } });
        return HttpResponse.json({ trigger: { id: 42, ...createParams, active: false } });
      }),
    );
    const create = tool(context(), 'create_sandbox_trigger');
    await create.handler(create.inputSchema.parse({ ...createParams, active: false }));
    expect(writes).toBe(1);
  });

  it('refuses suspension when the signed-in user ID is null without a PUT', async () => {
    allowSandbox();
    let writes = 0;
    mswServer.use(
      http.get(`${API}/users/me`, () => HttpResponse.json({ user: { id: null } })),
      http.put(`${API}/users/2`, () => {
        writes++;
        return HttpResponse.json({ user: { id: 2 } });
      }),
    );
    await expect(
      tool(context(), 'set_sandbox_user_suspension').handler({ user_id: 2, suspended: true }),
    ).rejects.toThrow('signed-in user ID');
    expect(writes).toBe(0);
  });

  it.each(['create_sandbox_trigger', 'update_sandbox_trigger'])(
    'rejects unknown nested trigger fields in %s',
    (name) => {
      const schema = tool(context(), name).inputSchema;
      for (const fields of [
        { conditions: { all: [{ field: 'status', operator: 'is', values: ['open'] }] } },
        { conditions: { all: [], extra: true } },
        { actions: [{ field: 'priority', value: 'high', values: ['high'] }] },
      ])
        expect(schema.safeParse({ ...createParams, trigger_id: 42, ...fields }).success).toBe(
          false,
        );
    },
  );

  it.each(['', '   ', '\n\t'])('rejects blank end-user comments %j even with solved', (comment) => {
    const schema = tool(
      { ...context(), impersonate: true },
      'update_ticket_as_end_user',
    ).inputSchema;
    expect(schema.safeParse({ ticket_id: 42, end_user_id: 2, comment, solved: true }).success).toBe(
      false,
    );
  });

  it('trims end-user comments', () => {
    const schema = tool(
      { ...context(), impersonate: true },
      'update_ticket_as_end_user',
    ).inputSchema;
    expect(
      schema.parse({ ticket_id: 42, end_user_id: 2, comment: '  Calibration  ' }),
    ).toMatchObject({ comment: 'Calibration' });
  });

  it('updates only supplied trigger fields and replaces conditions/actions', async () => {
    allowSandbox();
    const fields = {
      title: 'Revised',
      conditions: { any: [] },
      actions: [{ field: 'tags', value: ['calibration'] }],
      active: false,
      description: 'Test rule',
      category_id: '8',
      position: 2,
    };
    mswServer.use(
      http.put(`${API}/triggers/42`, async ({ request }) => {
        expect(await request.json()).toEqual({ trigger: fields });
        return HttpResponse.json({ trigger: { id: 42, ...fields } });
      }),
    );
    const update = tool(context(), 'update_sandbox_trigger');
    const response = await update.handler(update.inputSchema.parse({ trigger_id: 42, ...fields }));
    expect(JSON.parse(String(response.content[0]?.text))).toMatchInlineSnapshot(`
      {
        "active": false,
        "category_id": "8",
        "id": 42,
        "position": 2,
        "title": "Revised",
      }
    `);
    expect(update.inputSchema.safeParse({ trigger_id: 42 }).success).toBe(false);
    expect(update.inputSchema.safeParse({ trigger_id: 42, active: false }).success).toBe(true);
    expect(update.inputSchema.safeParse({ trigger_id: 42, actions: [] }).success).toBe(false);
  });

  it('deletes a trigger with DELETE and accepts HTTP 204', async () => {
    allowSandbox();
    let deletes = 0;
    mswServer.use(
      http.delete(`${API}/triggers/42`, ({ request }) => {
        expect(request.body).toBeNull();
        deletes++;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const remove = tool(context(), 'delete_sandbox_trigger');
    expect(remove.annotations.destructiveHint).toBe(true);
    const response = await remove.handler({ trigger_id: 42 });
    expect(JSON.parse(String(response.content[0]?.text))).toMatchInlineSnapshot(`
      {
        "deleted": true,
        "id": 42,
      }
    `);
    expect(deletes).toBe(1);
  });

  it.each([true, false])(
    'sets suspended=%s after checking the signed-in user',
    async (suspended) => {
      allowSandbox();
      mswServer.use(
        http.get(`${API}/users/me`, () => HttpResponse.json({ user: { id: 1 } })),
        http.put(`${API}/users/2`, async ({ request }) => {
          expect(await request.json()).toEqual({ user: { suspended } });
          return HttpResponse.json({
            user: { id: 2, role: 'agent', suspended, email: 'private@example.test' },
          });
        }),
      );
      const response = await tool(context(), 'set_sandbox_user_suspension').handler({
        user_id: 2,
        suspended,
      });
      const returned = JSON.parse(String(response.content[0]?.text));
      expect(returned.suspended).toBe(suspended);
      const { suspended: _suspended, ...identity } = returned;
      expect(identity).toMatchInlineSnapshot(`
        {
          "id": 2,
          "role": "agent",
        }
      `);
    },
  );

  it('refuses changes to the signed-in user', async () => {
    allowSandbox();
    let writes = 0;
    mswServer.use(
      http.get(`${API}/users/me`, () => HttpResponse.json({ user: { id: 1 } })),
      http.put(`${API}/users/1`, () => {
        writes++;
        return HttpResponse.json({});
      }),
    );
    await expect(
      tool(context(), 'set_sandbox_user_suspension').handler({ user_id: 1, suspended: true }),
    ).rejects.toThrow('signed-in user');
    expect(writes).toBe(0);
  });

  it('exposes impersonation only with the operator opt-in', () => {
    expect(
      createAdminTools(context()).some((entry) => entry.name === 'update_ticket_as_end_user'),
    ).toBe(false);
    expect(tool({ ...context(), impersonate: true }, 'update_ticket_as_end_user').readOnly).toBe(
      false,
    );
  });

  it.each([
    { comment: 'Public calibration reply' },
    { solved: true },
    { comment: 'Done', solved: true },
  ])('updates the Requests API as the end user: %j', async (fields) => {
    allowSandbox();
    let writes = 0;
    mswServer.use(
      http.get(`${API}/users/2`, () => HttpResponse.json({ user: { id: 2, role: 'end-user' } })),
      http.put(`${API}/requests/42`, async ({ request }) => {
        writes++;
        expect(request.headers.get('X-On-Behalf-Of')).toBe('2');
        expect(request.headers.get('Authorization')).toBe('Bearer sandbox-token');
        expect(await request.json()).toEqual({
          request: {
            ...(fields.comment ? { comment: { body: fields.comment } } : {}),
            ...(fields.solved ? { solved: true } : {}),
          },
        });
        return HttpResponse.json({ request: { id: 42, status: 'solved', subject: 'Private' } });
      }),
    );
    const update = tool({ ...context(), impersonate: true }, 'update_ticket_as_end_user');
    const response = await update.handler(
      update.inputSchema.parse({ ticket_id: 42, end_user_id: 2, ...fields }),
    );
    expect(JSON.parse(String(response.content[0]?.text))).toMatchInlineSnapshot(`
      {
        "id": 42,
        "status": "solved",
      }
    `);
    expect(writes).toBe(1);
    expect(update.inputSchema.safeParse({ ticket_id: 42, end_user_id: 2 }).success).toBe(false);
    expect(
      update.inputSchema.safeParse({ ticket_id: 42, end_user_id: 2, solved: false }).success,
    ).toBe(false);
  });

  it.each(['agent', 'admin', undefined])('refuses impersonating role %s', async (role) => {
    allowSandbox();
    let writes = 0;
    mswServer.use(
      http.get(`${API}/users/2`, () => HttpResponse.json({ user: { id: 2, role } })),
      http.put(`${API}/requests/42`, () => {
        writes++;
        return HttpResponse.json({});
      }),
    );
    await expect(
      tool({ ...context(), impersonate: true }, 'update_ticket_as_end_user').handler({
        ticket_id: 42,
        end_user_id: 2,
        comment: 'Test',
      }),
    ).rejects.toThrow('end-user');
    expect(writes).toBe(0);
  });

  it.each([
    ['update_sandbox_trigger', { trigger_id: 42, active: false }],
    ['delete_sandbox_trigger', { trigger_id: 42 }],
    ['set_sandbox_user_suspension', { user_id: 2, suspended: true }],
    ['update_ticket_as_end_user', { ticket_id: 42, end_user_id: 2, solved: true }],
  ] as const)('guards %s before other reads or writes', async (name, params) => {
    let otherCalls = 0;
    mswServer.use(
      http.get(`${API}/account`, () =>
        HttpResponse.json({ account: { sandbox: false, subdomain: 'testsubdomain' } }),
      ),
      http.all(`${API}/*`, ({ request }) => {
        if (!request.url.endsWith('/account')) otherCalls++;
        return undefined;
      }),
    );
    await expect(tool({ ...context(), impersonate: true }, name).handler(params)).rejects.toThrow(
      'Refused:',
    );
    expect(otherCalls).toBe(0);
  });
});
