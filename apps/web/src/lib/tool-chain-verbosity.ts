import { useCallback, useEffect, useState } from 'react';
import { recoveryScope } from '../api';

export type ToolChainVerbosity = 'standard' | 'compact' | 'summary' | 'hidden';

export const TOOL_CHAIN_VERBOSITY_OPTIONS: ReadonlyArray<{ value: ToolChainVerbosity; labelKey: 'Standard' | 'Compact' | 'Summary' | 'Hidden' }> = [
  { value: 'standard', labelKey: 'Standard' },
  { value: 'compact', labelKey: 'Compact' },
  { value: 'summary', labelKey: 'Summary' },
  { value: 'hidden', labelKey: 'Hidden' },
];

const EVENT_NAME = 'aod:tool-chain-verbosity-change';
const STORAGE_PREFIX = 'aod.tool-verbosity:v1:';

function storageKey(sessionKey: string, scope = recoveryScope()): string {
  return `${STORAGE_PREFIX}${scope ?? 'default'}:${sessionKey}`;
}

export function readToolChainVerbosity(sessionKey: string | undefined, scope = recoveryScope()): ToolChainVerbosity {
  if (!sessionKey || typeof window === 'undefined') return 'standard';
  try {
    const raw = window.localStorage.getItem(storageKey(sessionKey, scope));
    if (raw === 'standard' || raw === 'compact' || raw === 'summary' || raw === 'hidden') return raw;
  } catch { /* ignore storage errors */ }
  return 'standard';
}

export function writeToolChainVerbosity(sessionKey: string, value: ToolChainVerbosity, scope = recoveryScope()): void {
  if (typeof window === 'undefined') return;
  try {
    if (value === 'standard') window.localStorage.removeItem(storageKey(sessionKey, scope));
    else window.localStorage.setItem(storageKey(sessionKey, scope), value);
  } catch { /* ignore storage errors */ }
  window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: { sessionKey, scope: scope ?? 'default', value } }));
}

export function useSessionToolChainVerbosity(sessionKey: string | undefined): [ToolChainVerbosity, (next: ToolChainVerbosity) => void] {
  const scope = recoveryScope();
  const [value, setValue] = useState<ToolChainVerbosity>(() => readToolChainVerbosity(sessionKey, scope));

  useEffect(() => {
    setValue(readToolChainVerbosity(sessionKey, scope));
    if (!sessionKey) return;
    const onEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionKey?: string; scope?: string; value?: ToolChainVerbosity }>).detail;
      if (detail?.sessionKey === sessionKey && (detail.scope ?? 'default') === (scope ?? 'default') && detail.value) {
        setValue(detail.value);
      }
    };
    window.addEventListener(EVENT_NAME, onEvent);
    return () => window.removeEventListener(EVENT_NAME, onEvent);
  }, [sessionKey, scope]);

  const update = useCallback((next: ToolChainVerbosity) => {
    if (!sessionKey) return;
    setValue(next);
    writeToolChainVerbosity(sessionKey, next, scope);
  }, [sessionKey, scope]);

  return [value, update];
}
