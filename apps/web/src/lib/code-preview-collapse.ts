import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { recoveryScope } from '../api.js';
import { useFederatedBinding } from './federated-scope.js';

const STORAGE_PREFIX = 'aod.code-preview-collapsed:v1:';
const CHANGE_EVENT = 'aod:code-preview-collapse-change';

function storageKey(scope: string | undefined, binding: string | undefined, sessionKey: string): string {
  return `${STORAGE_PREFIX}${JSON.stringify([scope ?? '', binding ?? 'local', sessionKey])}`;
}

export function readCodePreviewCollapsed(
  sessionKey: string | undefined,
  binding?: string | undefined,
  scope = recoveryScope(),
): boolean {
  if (!sessionKey || typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(storageKey(scope, binding, sessionKey)) === '1';
  } catch {
    return false;
  }
}

export function writeCodePreviewCollapsed(
  sessionKey: string | undefined,
  collapsed: boolean,
  binding?: string | undefined,
  scope = recoveryScope(),
): void {
  if (!sessionKey || typeof window === 'undefined') return;
  try {
    const key = storageKey(scope, binding, sessionKey);
    if (collapsed) window.localStorage.setItem(key, '1');
    else window.localStorage.removeItem(key);
  } catch {
    /* ignore storage errors */
  }
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT, {
    detail: { key: storageKey(scope, binding, sessionKey), collapsed },
  }));
}

export type SessionCodePreviewState = {
  collapsed: boolean;
  generation: number;
  setAllCollapsed: (collapsed: boolean) => void;
  toggleAll: () => void;
};

const DEFAULT_STATE: SessionCodePreviewState = {
  collapsed: false,
  generation: 0,
  setAllCollapsed: () => {},
  toggleAll: () => {},
};

export const SessionCodePreviewContext = createContext<SessionCodePreviewState>(DEFAULT_STATE);

export function useSessionCodePreviewProvider(
  sessionKey: string | undefined,
  explicitBinding?: string | undefined,
): SessionCodePreviewState {
  const ctxBinding = useFederatedBinding();
  const binding = explicitBinding ?? ctxBinding;
  const scope = recoveryScope();
  const fullKey = storageKey(scope, binding, sessionKey ?? '');
  const [state, setState] = useState<{ collapsed: boolean; generation: number }>(() => ({
    collapsed: readCodePreviewCollapsed(sessionKey, binding, scope),
    generation: 0,
  }));

  useEffect(() => {
    setState({ collapsed: readCodePreviewCollapsed(sessionKey, binding, scope), generation: 0 });
  }, [fullKey, sessionKey, binding, scope]);

  useEffect(() => {
    if (!sessionKey || typeof window === 'undefined') return;
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<{ key?: string; collapsed?: boolean }>).detail;
      if (!detail || detail.key !== fullKey || typeof detail.collapsed !== 'boolean') return;
      const nextCollapsed = detail.collapsed;
      setState(prev => ({
        collapsed: nextCollapsed,
        generation: prev.generation + 1,
      }));
    };
    window.addEventListener(CHANGE_EVENT, onChange);
    return () => window.removeEventListener(CHANGE_EVENT, onChange);
  }, [fullKey, sessionKey]);

  const setAllCollapsed = useCallback((collapsed: boolean) => {
    if (!sessionKey) return;
    writeCodePreviewCollapsed(sessionKey, collapsed, binding, scope);
  }, [sessionKey, binding, scope]);

  const toggleAll = useCallback(() => {
    if (!sessionKey) return;
    writeCodePreviewCollapsed(sessionKey, !state.collapsed, binding, scope);
  }, [sessionKey, binding, scope, state.collapsed]);

  return useMemo(() => ({
    collapsed: state.collapsed,
    generation: state.generation,
    setAllCollapsed,
    toggleAll,
  }), [state.collapsed, state.generation, setAllCollapsed, toggleAll]);
}

export function useCodePreviewCollapse(): SessionCodePreviewState {
  return useContext(SessionCodePreviewContext);
}
