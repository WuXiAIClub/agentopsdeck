/**
 * OSC 7501 rate-limiting, deduplication, and terminal title/badge mapping
 * (OSC-03, OSC-04, OSC-05, OSC-06, OSC-07).
 */

export class OscStatusDeduplicator {
  private lastSignature = '';

  shouldEmit(signature: string): boolean {
    if (signature === this.lastSignature) return false;
    this.lastSignature = signature;
    return true;
  }

  reset(): void {
    this.lastSignature = '';
  }
}
