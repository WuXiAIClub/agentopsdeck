/**
 * Shared runtime type-narrowing guards replacing unsafe casts
 * (TYP-02, TYP-03, TYP-04, TYP-05, TYP-06, TYP-08, TYP-09, TYP-13, TYP-14).
 */

export function assertUnreachable(value: never, context = 'unexpected value'): never {
  throw new Error(`${context}: ${String(value)}`);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}
