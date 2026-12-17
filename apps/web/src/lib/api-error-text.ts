import { isApiErrorCode, type ApiErrorCode } from '@agentopsdeck/shared';
import type { TranslationKey } from './translations.js';

const API_ERROR_KEYS: Partial<Record<ApiErrorCode, TranslationKey>> = {
  unauthorized: 'Unauthorized',
  forbidden: 'Forbidden',
  not_found: 'Not found',
  auth_scope_changed: 'Authenticated account or Hub changed; reload before continuing',
  update_already_running: 'An update or check is already in progress',
  self_update_not_configured: 'Self-update is not configured on this server',
  session_not_found: 'Session not found',
};

/** Resolve a structured API error code to a catalog TranslationKey when mapped. */
export function apiErrorTranslationKey(code: unknown): TranslationKey | undefined {
  return isApiErrorCode(code) ? API_ERROR_KEYS[code] : undefined;
}
