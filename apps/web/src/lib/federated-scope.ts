import { createContext, useContext } from 'react';
import type { PaneFederation } from './workspace-layout.js';

let activeBinding: string | undefined;

export const FederatedBindingContext = createContext<PaneFederation | undefined>(undefined);

export function useFederatedCard(): PaneFederation | undefined {
  return useContext(FederatedBindingContext);
}

export function useFederatedBinding(): string | undefined {
  return useContext(FederatedBindingContext)?.binding;
}

export function getActiveFederatedBinding(): string | undefined {
  return activeBinding;
}

export function withFederatedBinding<T>(binding: string | undefined, fn: () => T): T {
  if (!binding) return fn();
  const prev = activeBinding;
  activeBinding = binding;
  try {
    return fn();
  } finally {
    activeBinding = prev;
  }
}

export function rewriteFederatedApiPath(path: string, binding = activeBinding): string {
  if (!binding || !path.startsWith('/api/')) return path;
  if (path.startsWith('/api/hub/v1/federation/') || path.startsWith('/api/auth/')) return path;
  return `/api/hub/v1/federation/proxy/${encodeURIComponent(binding)}${path}`;
}
