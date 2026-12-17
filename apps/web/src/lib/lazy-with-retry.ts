import { lazy, type ComponentType, type LazyExoticComponent } from 'react';

export interface LazyRetryOptions {
  retries?: number;
  baseDelayMs?: number;
}

/**
 * Retries a dynamic module import with exponential backoff before rejecting (RES-14).
 * Prevents transient chunk-fetch failures from permanently poisoning React.lazy().
 */
export async function importWithRetry<T>(
  importer: () => Promise<T>,
  options: LazyRetryOptions = {},
): Promise<T> {
  const retries = Math.max(0, Math.floor(options.retries ?? 2));
  const baseDelayMs = Math.max(0, Math.floor(options.baseDelayMs ?? 300));
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await importer();
    } catch (error) {
      lastError = error;
      if (attempt < retries && baseDelayMs > 0) {
        const delay = baseDelayMs * Math.pow(2, attempt);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
  throw lastError;
}

export function lazyWithRetry<T extends ComponentType<any>>(
  importer: () => Promise<{ default: T }>,
  options: LazyRetryOptions = {},
): LazyExoticComponent<T> {
  return lazy(() => importWithRetry(importer, options));
}
