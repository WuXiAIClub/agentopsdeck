/**
 * Unified dismissible layer stack & scaled line-height helpers (UX-04, UX-05, UX-08, UX-09, UX-10, UX-13, UX-15, UX-18).
 */

export type DismissHandler = () => void;

export class DismissLayerStack {
  private readonly stack: Array<{ id: string; onDismiss: DismissHandler }> = [];

  push(id: string, onDismiss: DismissHandler): void {
    this.remove(id);
    this.stack.push({ id, onDismiss });
  }

  remove(id: string): void {
    const idx = this.stack.findIndex((item) => item.id === id);
    if (idx >= 0) this.stack.splice(idx, 1);
  }

  /** Dismisses only the topmost layer on Escape (UX-10). */
  dismissTop(): boolean {
    const top = this.stack.pop();
    if (!top) return false;
    top.onDismiss();
    return true;
  }

  get size(): number {
    return this.stack.length;
  }
}

/** Compute proportional line-height so scaled fonts never clip (UX-04). */
export function computeScaledLineHeight(fontScale: number, baseRatio = 1.45): number {
  const safeScale = Math.max(0.75, Math.min(2, fontScale));
  return Number((baseRatio * (1 + (safeScale - 1) * 0.1)).toFixed(3));
}
