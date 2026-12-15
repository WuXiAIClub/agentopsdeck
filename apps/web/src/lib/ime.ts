export type KeyLike = {
  key: string;
  keyCode?: number;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean };
};

/** Chrome/Firefox report isComposing; Safari sends keyCode 229 for the Enter that ends composition. */
export function isImeComposing(event: KeyLike): boolean {
  return event.nativeEvent?.isComposing === true || event.isComposing === true || event.keyCode === 229;
}

/** Enter without modifiers and outside IME composition. */
export function isPlainEnter(event: KeyLike): boolean {
  return event.key === 'Enter'
    && !event.shiftKey
    && !event.altKey
    && !event.ctrlKey
    && !event.metaKey
    && !isImeComposing(event);
}
