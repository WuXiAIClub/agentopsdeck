import { useCallback, useEffect, useState } from 'react';

export const ANTIGRAVITY_QUOTA_FX_STORAGE_KEY = 'agentopsdeck.antigravity-quota-fx';
export const ANTIGRAVITY_QUOTA_FX_CHANGE_EVENT = 'agentopsdeck:antigravity-quota-fx-change';
export const ANTIGRAVITY_QUOTA_PULSE_EVENT = 'agentopsdeck:antigravity-quota-pulse';

export type AntigravityQuotaPulseDetail = {
  sessionKey: string;
  kind: 'message' | 'tool';
  at: number;
};

export type AntigravityQuotaPulseMessage = {
  id: string;
  role: string;
  text: string;
  toolPhase?: string | undefined;
  toolCallId?: string | undefined;
};

export type AntigravityQuotaPulseSession = {
  sessionKey: string;
  source?: string | undefined;
  agentId?: string | undefined;
  sessionRef?: { runtimeId?: string | undefined } | undefined;
};

export function isAntigravitySession(session: AntigravityQuotaPulseSession | undefined | null): boolean {
  if (!session) return false;
  return session.source === 'antigravity'
    || session.agentId === 'antigravity'
    || session.sessionRef?.runtimeId === 'antigravity'
    || session.sessionKey.startsWith('antigravity:')
    || session.sessionKey.includes(':antigravity:');
}

function pulseKeyForMessage(msg: AntigravityQuotaPulseMessage): { key: string; kind: 'tool' | 'message' } | undefined {
  if (msg.role === 'tool' && (msg.toolPhase === 'result' || !msg.toolPhase)) {
    const id = msg.toolCallId || msg.id;
    return id ? { key: `tool:${id}`, kind: 'tool' } : undefined;
  }
  if (msg.role === 'assistant' && msg.text.trim()) {
    return msg.id ? { key: `assistant:${msg.id}`, kind: 'message' } : undefined;
  }
  return undefined;
}

const MAX_TRACKED_KEYS = 512;

/** ID-based tracker for live Antigravity quota flow pulses.
 * - Never emits on initial page load / history hydration (waits for !loading).
 * - Never emits when older history is prepended via scroll-up pagination.
 * - Keeps emitting reliably on full sliding windows (e.g., 80-message cap) where
 *   total message counts no longer increase. */
export class AntigravityQuotaPulseTracker {
  private sessionKey: string | undefined;
  private initialized = false;
  private seenKeys = new Set<string>();

  private remember(key: string): void {
    this.seenKeys.add(key);
    if (this.seenKeys.size > MAX_TRACKED_KEYS) {
      const excess = this.seenKeys.size - MAX_TRACKED_KEYS;
      let removed = 0;
      for (const oldest of this.seenKeys) {
        this.seenKeys.delete(oldest);
        removed += 1;
        if (removed >= excess) break;
      }
    }
  }

  observe(
    sessionKey: string,
    messages: readonly AntigravityQuotaPulseMessage[],
    loading: boolean,
  ): Array<'tool' | 'message'> {
    if (this.sessionKey !== sessionKey) {
      this.sessionKey = sessionKey;
      this.initialized = false;
      this.seenKeys.clear();
    }

    if (!this.initialized) {
      // Wait for initial history fetch to finish before seeding so page refresh
      // never triggers a spurious pulse when history hydrates from 0 -> N.
      if (loading && messages.length === 0) return [];
      for (const msg of messages) {
        const entry = pulseKeyForMessage(msg);
        if (entry) this.remember(entry.key);
      }
      if (!loading || messages.length > 0) {
        this.initialized = true;
      }
      return [];
    }

    // Find the last index of any message we have already seen. Any unseen message
    // appearing *before* that index was prepended by older-history pagination and
    // must be recorded silently without firing a pulse.
    let lastSeenIndex = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const entry = pulseKeyForMessage(messages[i]!);
      if (entry && this.seenKeys.has(entry.key)) {
        lastSeenIndex = i;
        break;
      }
    }

    let sawNewTool = false;
    let sawNewMessage = false;
    for (let i = 0; i < messages.length; i += 1) {
      const entry = pulseKeyForMessage(messages[i]!);
      if (!entry || this.seenKeys.has(entry.key)) continue;
      this.remember(entry.key);
      if (i > lastSeenIndex) {
        if (entry.kind === 'tool') sawNewTool = true;
        else sawNewMessage = true;
      }
    }

    const pulses: Array<'tool' | 'message'> = [];
    if (sawNewTool) pulses.push('tool');
    if (sawNewMessage) pulses.push('message');
    return pulses;
  }
}

export function readAntigravityQuotaFxEnabled(): boolean {
  try {
    const raw = localStorage.getItem(ANTIGRAVITY_QUOTA_FX_STORAGE_KEY);
    return raw !== 'false';
  } catch {
    return true;
  }
}

export function writeAntigravityQuotaFxEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(ANTIGRAVITY_QUOTA_FX_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    /* Ignore storage quota errors */
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(ANTIGRAVITY_QUOTA_FX_CHANGE_EVENT, { detail: { enabled } }));
  }
}

export function emitAntigravityQuotaPulse(detail: { sessionKey: string; kind: 'message' | 'tool' }): void {
  if (typeof window === 'undefined' || !detail.sessionKey) return;
  if (!readAntigravityQuotaFxEnabled()) return;
  const payload: AntigravityQuotaPulseDetail = {
    sessionKey: detail.sessionKey,
    kind: detail.kind,
    at: Date.now(),
  };
  window.dispatchEvent(new CustomEvent<AntigravityQuotaPulseDetail>(ANTIGRAVITY_QUOTA_PULSE_EVENT, { detail: payload }));
}

export function useAntigravityQuotaFxEnabled(): [boolean, (next: boolean) => void] {
  const [enabled, setEnabled] = useState<boolean>(() => readAntigravityQuotaFxEnabled());

  useEffect(() => {
    const onChange = () => setEnabled(readAntigravityQuotaFxEnabled());
    window.addEventListener(ANTIGRAVITY_QUOTA_FX_CHANGE_EVENT, onChange);
    window.addEventListener('storage', onChange);
    return () => {
      window.removeEventListener(ANTIGRAVITY_QUOTA_FX_CHANGE_EVENT, onChange);
      window.removeEventListener('storage', onChange);
    };
  }, []);

  const update = useCallback((next: boolean) => {
    setEnabled(next);
    writeAntigravityQuotaFxEnabled(next);
  }, []);

  return [enabled, update];
}
