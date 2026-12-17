const PHONE_WIDTH_BREAKPOINT = 700;
const MOBILE_HYSTERESIS_PX = 24;
const STANDALONE_IPAD_COMPACT_BREAKPOINT = 760;

export type ShellLayoutOverride = 'auto' | 'mobile' | 'desktop';

export function shouldUseMobileShell(params: {
  width: number;
  userAgent: string;
  maxTouchPoints?: number;
  standalone?: boolean;
  previousMobile?: boolean;
  override?: ShellLayoutOverride;
}) {
  if (params.override === 'mobile') return true;
  if (params.override === 'desktop') return false;

  const width = Number(params.width);
  const ua = params.userAgent || '';
  const touchPoints = params.maxTouchPoints ?? 0;
  const iPadUa = /iPad/i.test(ua);
  const iPadDesktopUa = /Macintosh/i.test(ua) && touchPoints > 1;
  const phoneUa = /iPhone|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua) || /Android.+Mobile/i.test(ua);

  if (phoneUa) return true;
  if (iPadUa || iPadDesktopUa) {
    // Installed iPad PWAs and Split View / Slide Over narrow windows (<700px)
    // leave the desktop deck cramped, so fall back to the mobile shell.
    if (width < PHONE_WIDTH_BREAKPOINT) return true;
    return Boolean(params.standalone) && width < STANDALONE_IPAD_COMPACT_BREAKPOINT;
  }
  const threshold = params.previousMobile
    ? PHONE_WIDTH_BREAKPOINT + MOBILE_HYSTERESIS_PX
    : PHONE_WIDTH_BREAKPOINT;
  return width < threshold;
}
