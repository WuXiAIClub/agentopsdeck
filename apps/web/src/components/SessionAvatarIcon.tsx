import {
  BookOpen,
  Bot,
  Bug,
  Code2,
  Cpu,
  Database,
  FlaskConical,
  Globe,
  Layers,
  Rocket,
  Shield,
  Sparkles,
  Star,
  Terminal,
  Wrench,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import type { SessionIconPreset } from '@agentopsdeck/shared';
import { cn } from '../lib/cn';

export const SESSION_ICON_MAP: Record<SessionIconPreset, LucideIcon> = {
  bot: Bot,
  code: Code2,
  terminal: Terminal,
  bug: Bug,
  rocket: Rocket,
  database: Database,
  cpu: Cpu,
  globe: Globe,
  flask: FlaskConical,
  book: BookOpen,
  wrench: Wrench,
  layers: Layers,
  zap: Zap,
  shield: Shield,
  sparkles: Sparkles,
  star: Star,
};

export function SessionAvatarIcon({
  icon,
  color,
  size = 14,
  className,
}: {
  icon?: string | undefined;
  color?: string | undefined;
  size?: number | undefined;
  className?: string | undefined;
}) {
  const PresetIcon = icon && icon in SESSION_ICON_MAP ? SESSION_ICON_MAP[icon as SessionIconPreset] : undefined;
  const isEmoji = Boolean(icon && !PresetIcon && /\p{Extended_Pictographic}/u.test(icon));
  const style = color ? { color } : undefined;
  if (isEmoji) {
    return (
      <span
        aria-hidden="true"
        className={cn('session-avatar-emoji inline-flex items-center justify-center leading-none', className)}
        style={{ fontSize: `${Math.max(12, size)}px` }}
      >
        {icon}
      </span>
    );
  }
  const Icon = PresetIcon ?? Bot;
  return <Icon size={size} aria-hidden="true" className={className} style={style} />;
}
