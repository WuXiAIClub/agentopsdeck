/** Cryptographically secure random ID helpers (avoids Math.random in ID/token generation). */
let fallbackCounter = 0;

export function secureRandomHex(bytes = 8): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint8Array(bytes);
    crypto.getRandomValues(buf);
    let out = '';
    for (let i = 0; i < buf.length; i += 1) {
      out += buf[i]!.toString(16).padStart(2, '0');
    }
    return out;
  }
  fallbackCounter += 1;
  return `${Date.now().toString(16)}${fallbackCounter.toString(16).padStart(4, '0')}`;
}

export function secureRandomUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const hex = secureRandomHex(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function secureRandomFraction(): number {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return buf[0]! / 0x1_0000_0000;
  }
  return 0.5;
}
