import React from 'react';
import { cn } from '../lib/cn';
import { parseOrchestrationMessage } from '../lib/orchestration-message-format';
import { OrchestrationDirectiveCard, OrchestrationEnvelopeCard } from './OrchestrationMessageCard';

export interface OrchestrationMessageRendererProps {
  text: string;
  tone: 'default' | 'user';
  className?: string;
  renderMarkdown: (text: string, key: string) => React.ReactNode;
}

export default function OrchestrationMessageRenderer({
  text,
  tone,
  className,
  renderMarkdown,
}: OrchestrationMessageRendererProps) {
  const parsed = React.useMemo(() => parseOrchestrationMessage(text), [text]);
  if (!parsed.hasOrchestrationContent) {
    return <>{renderMarkdown(text, 'orch-fallback')}</>;
  }
  return (
    <div className={cn('aod-orch-message-stack', className)}>
      {parsed.envelope ? <OrchestrationEnvelopeCard envelope={parsed.envelope} tone={tone} /> : null}
      {parsed.segments.map((segment, index) => (
        segment.type === 'directive' && segment.directive ? (
          <OrchestrationDirectiveCard key={`orch-dir-${index}`} directive={segment.directive} tone={tone} />
        ) : segment.text ? (
          <React.Fragment key={`orch-md-${index}`}>{renderMarkdown(segment.text, `orch-md-${index}`)}</React.Fragment>
        ) : null
      ))}
    </div>
  );
}
