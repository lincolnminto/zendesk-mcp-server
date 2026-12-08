/** Admin tools gated by the operator's local export directory. No tool imports. */
export const ADMIN_TOOL_NAMES: readonly string[] = [
  'export_account_config',
  'export_data',
  'record_goldens',
  'list_api_tokens',
  'export_audit_logs',
  'create_sandbox_trigger',
  'update_sandbox_trigger',
  'delete_sandbox_trigger',
  'set_sandbox_user_suspension',
  'update_ticket_as_end_user',
];
