import * as z from 'zod/v4';
import { zendeskDelete, zendeskGet, zendeskPost, zendeskPut } from '../client/zendesk-api';
import type { ToolContext, ToolDefinition, ToolResult } from './definitions';

const verified = new WeakSet<ToolContext>();

const requireSandbox = async (ctx: ToolContext, token: string): Promise<void> => {
  if (verified.has(ctx)) return;
  // TODO: /api/v2/account is undocumented. Observed on a sandbox:
  // {"account":{"subdomain":"...","sandbox":true,...}}; production returns sandbox:false.
  // Do not use account/settings.active_features.sandbox: documented as "Account
  // has a sandbox", it identifies a production account that owns sandboxes.
  // A failed GET propagates unchanged (a 401 must still reach the sign-in
  // backstop); either way no write is sent and nothing is cached.
  const { account } = await zendeskGet<{
    account?: { sandbox?: unknown; subdomain?: unknown } | null;
  }>(ctx.subdomain, token, '/account');
  if (account?.sandbox !== true || account.subdomain !== ctx.subdomain) {
    throw new Error(
      `Refused: ${ctx.subdomain} is not a Zendesk sandbox account; sandbox tools only write to sandboxes.`,
    );
  }
  verified.add(ctx);
};

const value = z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()]);
const condition = z
  .object({
    field: z.string().describe('Zendesk trigger condition field, e.g. status.'),
    operator: z.string().describe('Zendesk condition operator, e.g. is.'),
    value: value.optional().describe('Condition value; omit for operators that take no value.'),
  })
  .strict();
const triggerFields = {
  title: z.string().describe('Trigger title shown in Admin Center.'),
  conditions: z
    .object({
      all: z.array(condition).optional().describe('Conditions that must all match.'),
      any: z.array(condition).optional().describe('Conditions of which at least one must match.'),
    })
    .strict()
    .describe('Complete trigger conditions; updates replace the whole conditions set.'),
  actions: z
    .array(
      z
        .object({
          field: z.string().describe('Zendesk action field, e.g. priority.'),
          value: value.describe('Value the action assigns.'),
        })
        .strict(),
    )
    .min(1)
    .describe('Complete action list; updates replace the whole list.'),
  active: z
    .boolean()
    .optional()
    .describe('Whether the trigger runs; defaults to true on creation.'),
  description: z.string().optional().describe('Explanation of the trigger for administrators.'),
  category_id: z
    .string()
    .optional()
    .describe(
      'Existing category ID from the account configuration export (triggers or trigger categories).',
    ),
  position: z.number().int().optional().describe('Execution order position.'),
};
const result = (data: unknown): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
});
interface Trigger {
  id: number;
  title: string;
  active: boolean;
  position: number;
  category_id: string | null;
}
const triggerResult = ({ id, title, active, position, category_id }: Trigger): ToolResult =>
  result({ id, title, active, position, category_id });

const createTrigger = (ctx: ToolContext): ToolDefinition => ({
  name: 'create_sandbox_trigger',
  namespace: 'admin',
  readOnly: false,
  title: 'Create Sandbox Trigger',
  description:
    'Create a sandbox-only ticket trigger; refused outside the configured Zendesk sandbox. ' +
    'Use for calibration of business rules; creates a rule that can modify tickets and send notifications when active (default true). ' +
    'Requires admin permissions; returns id, title, active, position and category_id.',
  inputSchema: z.object(triggerFields),
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  handler: async (params) => {
    const token = await ctx.getToken();
    await requireSandbox(ctx, token);
    const { trigger } = await zendeskPost<{ trigger: Trigger }>(ctx.subdomain, token, '/triggers', {
      trigger: { ...params, active: params['active'] ?? true },
    });
    return triggerResult(trigger);
  },
});

const triggerId = z.number().int().positive().describe('ID of the sandbox trigger to change.');
const updateTrigger = (ctx: ToolContext): ToolDefinition => ({
  name: 'update_sandbox_trigger',
  namespace: 'admin',
  readOnly: false,
  title: 'Update Sandbox Trigger',
  description:
    'Update a sandbox-only ticket trigger; refused outside the configured Zendesk sandbox. ' +
    'Use to calibrate an existing rule; changes its behavior, which can modify tickets or send notifications. ' +
    'Supply at least one change. Conditions and actions replace their whole sets; omitted fields stay unchanged. ' +
    'Requires admin permissions; returns id, title, active, position and category_id.',
  inputSchema: z
    .object({
      ...triggerFields,
      title: triggerFields.title
        .optional()
        .describe('Replacement title shown in Admin Center; omit to keep the current title.'),
      conditions: triggerFields.conditions
        .optional()
        .describe('Replace the entire conditions set; omitted all/any lists are not preserved.'),
      actions: triggerFields.actions
        .optional()
        .describe('Replace all actions with this nonempty list; omit to keep existing actions.'),
      trigger_id: triggerId,
    })
    .refine(
      (params) =>
        Object.entries(params).some(([key, entry]) => key !== 'trigger_id' && entry !== undefined),
      { message: 'Supply at least one trigger field to update.' },
    ),
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  handler: async (params) => {
    const { trigger_id, ...fields } = params;
    const token = await ctx.getToken();
    await requireSandbox(ctx, token);
    const { trigger } = await zendeskPut<{ trigger: Trigger }>(
      ctx.subdomain,
      token,
      `/triggers/${trigger_id}`,
      { trigger: fields },
    );
    return triggerResult(trigger);
  },
});

const deleteTrigger = (ctx: ToolContext): ToolDefinition => ({
  name: 'delete_sandbox_trigger',
  namespace: 'admin',
  readOnly: false,
  title: 'Delete Sandbox Trigger',
  description:
    'Delete a sandbox-only ticket trigger permanently; refused outside the configured Zendesk sandbox. ' +
    'Use to remove a calibration rule after testing; its actions will no longer run and the rule cannot be restored by this tool. ' +
    'Requires admin permissions; returns the deleted trigger ID.',
  inputSchema: z.object({ trigger_id: triggerId }),
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  handler: async (params) => {
    const token = await ctx.getToken();
    await requireSandbox(ctx, token);
    await zendeskDelete(ctx.subdomain, token, `/triggers/${params['trigger_id']}`);
    return result({ id: params['trigger_id'], deleted: true });
  },
});

const setSuspension = (ctx: ToolContext): ToolDefinition => ({
  name: 'set_sandbox_user_suspension',
  namespace: 'admin',
  readOnly: false,
  title: 'Set Sandbox User Suspension',
  description:
    'Suspend or unsuspend a sandbox-only user; refused outside the configured Zendesk sandbox. ' +
    'Use to calibrate access and suspension behavior; changes whether the user can sign in. ' +
    'Refuses changes to the signed-in user. Requires permission to update users; returns id, role and suspended.',
  inputSchema: z.object({
    user_id: z
      .number()
      .int()
      .positive()
      .describe('ID of the sandbox user; cannot be the signed-in user.'),
    suspended: z.boolean().describe('True to suspend the user; false to restore access.'),
  }),
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  handler: async (params) => {
    const token = await ctx.getToken();
    await requireSandbox(ctx, token);
    const { user: me } = await zendeskGet<{ user?: { id?: unknown } | null }>(
      ctx.subdomain,
      token,
      '/users/me',
    );
    if (typeof me?.id !== 'number')
      throw new Error('Refused: cannot verify the signed-in user ID.');
    if (me.id === params['user_id'])
      throw new Error('Refused: cannot change suspension of the signed-in user.');
    const { user } = await zendeskPut<{ user: { id: number; role: string; suspended: boolean } }>(
      ctx.subdomain,
      token,
      `/users/${params['user_id']}`,
      { user: { suspended: params['suspended'] } },
    );
    return result({ id: user.id, role: user.role, suspended: user.suspended });
  },
});

const updateAsEndUser = (ctx: ToolContext): ToolDefinition => ({
  name: 'update_ticket_as_end_user',
  namespace: 'admin',
  readOnly: false,
  title: 'Update Sandbox Ticket as End User',
  description:
    'Post a public reply or solve a ticket as a sandbox-only end user; refused outside the configured Zendesk sandbox. ' +
    'Use to calibrate end-user ticket behavior; adds a public comment and/or changes the request to solved, attributed to that end user. ' +
    'Requires an admin OAuth token with impersonate scope and a verified end-user profile; refuses agent/admin targets. ' +
    'Uses the Requests API with X-On-Behalf-Of (end users cannot use the Tickets API); returns ticket id and request status. ' +
    'Available only with the operator impersonate opt-in.',
  inputSchema: z
    .object({
      ticket_id: z
        .number()
        .int()
        .positive()
        .describe('ID of the sandbox ticket/request visible to the end user.'),
      end_user_id: z
        .number()
        .int()
        .positive()
        .describe('ID of the verified end-user profile to act as.'),
      comment: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe('Public reply body attributed to the end user. Supply this and/or solved.'),
      solved: z
        .literal(true)
        .optional()
        .describe('Set true to solve the request as the end user. Supply this and/or comment.'),
    })
    .refine((params) => params.comment !== undefined || params.solved === true, {
      message: 'Supply a comment or solved: true.',
    }),
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  handler: async (params) => {
    const token = await ctx.getToken();
    await requireSandbox(ctx, token);
    const { user } = await zendeskGet<{ user: { role: string } }>(
      ctx.subdomain,
      token,
      `/users/${params['end_user_id']}`,
    );
    if (user.role !== 'end-user') throw new Error('Refused: target user must have role end-user.');
    const { request } = await zendeskPut<{ request: { id: number; status: string } }>(
      ctx.subdomain,
      token,
      `/requests/${params['ticket_id']}`,
      {
        request: {
          ...(params['comment'] !== undefined ? { comment: { body: params['comment'] } } : {}),
          ...(params['solved'] === true ? { solved: true } : {}),
        },
      },
      { 'X-On-Behalf-Of': String(params['end_user_id']) },
    );
    return result({ id: request.id, status: request.status });
  },
});

export const createSandboxTools = (ctx: ToolContext): ToolDefinition[] => [
  createTrigger(ctx),
  updateTrigger(ctx),
  deleteTrigger(ctx),
  setSuspension(ctx),
  ...(ctx.impersonate ? [updateAsEndUser(ctx)] : []),
];
