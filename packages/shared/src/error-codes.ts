export const API_ERROR_CODES = [
  'unauthorized',
  'forbidden',
  'not_found',
  'server_draining',
  'request_cancelled',
  'auth_scope_changed',
  'update_already_running',
  'self_update_not_configured',
  'invalid_command_key',
  'json_object_required',
  'session_not_found',
  'command_not_found',
  'conflicting_command_keys',
  'agent_not_ready',
  'token_export_limit',
  'passkey_challenge_capacity',
  'remote_command_expired',
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];
export type ApiErrorParams = Record<string, string | number>;

/** Wire shape. `error` keeps its legacy value (English sentence or code) for old clients and logs. */
export type ApiErrorBody = {
  error: string;
  code?: ApiErrorCode;
  message?: string;
  params?: ApiErrorParams;
};

const KNOWN_ERROR_CODES = new Set<string>(API_ERROR_CODES);

export function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === 'string' && KNOWN_ERROR_CODES.has(value);
}
