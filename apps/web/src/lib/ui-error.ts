import type { TranslationKey, TranslationParams } from './translations.js';

/** Typed UI-originated error whose message is guaranteed to be a catalog TranslationKey. */
export class UiError extends Error {
  constructor(
    readonly key: TranslationKey,
    readonly params?: TranslationParams,
  ) {
    super(key);
    this.name = 'UiError';
  }
}

export function describeUiError(
  error: unknown,
  t: (key: TranslationKey, params?: TranslationParams) => string,
): string {
  if (error instanceof UiError) return t(error.key, error.params);
  if (error instanceof Error) return error.message;
  return String(error);
}
