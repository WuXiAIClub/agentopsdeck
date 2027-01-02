import React, { useMemo } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { isPlainTextMarkdown } from '../lib/markdown-fast-path';
import { useI18n } from '../lib/i18n';
import { cn } from '../lib/cn';

function safeCompactUrl(url: string): string {
  if (!url) return '';
  if (/^https?:\/\/|^mailto:/i.test(url)) return defaultUrlTransform(url);
  return '';
}

export type CompactMarkdownProps = {
  text: string;
  inline?: boolean | undefined;
  className?: string | undefined;
};

/**
 * Lightweight, side-effect-free Markdown renderer for completion toasts,
 * notification center items, and session peek / quick-message previews.
 * Never triggers source-preview HTTP fetches, external image loads, or raw HTML.
 */
export const CompactMarkdown = React.memo(function CompactMarkdown({
  text,
  inline = false,
  className,
}: CompactMarkdownProps) {
  const { t } = useI18n();
  const normalized = text.trim();

  const components = useMemo<Components>(() => {
    const link: Components['a'] = ({ children, href }) =>
      href ? (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="compact-md-link"
          onClick={event => event.stopPropagation()}
        >
          {children}
        </a>
      ) : (
        <span>{children}</span>
      );
    const img: Components['img'] = ({ alt }) => (
      <span className="compact-md-image">[ {alt || t('Image')} ]</span>
    );

    if (inline) {
      return {
        p: ({ children }) => <span className="compact-md-inline-p">{children} </span>,
        h1: ({ children }) => <strong className="compact-md-inline-h">{children} </strong>,
        h2: ({ children }) => <strong className="compact-md-inline-h">{children} </strong>,
        h3: ({ children }) => <strong className="compact-md-inline-h">{children} </strong>,
        h4: ({ children }) => <strong className="compact-md-inline-h">{children} </strong>,
        h5: ({ children }) => <strong className="compact-md-inline-h">{children} </strong>,
        h6: ({ children }) => <strong className="compact-md-inline-h">{children} </strong>,
        ul: ({ children }) => <span className="compact-md-inline-list">{children}</span>,
        ol: ({ children }) => <span className="compact-md-inline-list">{children}</span>,
        li: ({ children }) => <span className="compact-md-inline-li">• {children} </span>,
        pre: ({ children }) => <code className="compact-md-code">{children}</code>,
        code: ({ children }) => <code className="compact-md-code">{children}</code>,
        blockquote: ({ children }) => <span className="compact-md-inline-quote">{children}</span>,
        hr: () => <span> · </span>,
        br: () => <span> </span>,
        img,
        a: link,
      };
    }

    return {
      p: ({ children }) => <p className="compact-md-p">{children}</p>,
      h1: ({ children }) => <p className="compact-md-h">{children}</p>,
      h2: ({ children }) => <p className="compact-md-h">{children}</p>,
      h3: ({ children }) => <p className="compact-md-h">{children}</p>,
      h4: ({ children }) => <p className="compact-md-h">{children}</p>,
      h5: ({ children }) => <p className="compact-md-h">{children}</p>,
      h6: ({ children }) => <p className="compact-md-h">{children}</p>,
      ul: ({ children }) => <ul className="compact-md-list">{children}</ul>,
      ol: ({ children }) => <ol className="compact-md-list is-ordered">{children}</ol>,
      li: ({ children }) => <li>{children}</li>,
      pre: ({ children }) => <pre className="compact-md-pre">{children}</pre>,
      code: ({ children, className: codeClass }) =>
        codeClass ? <code className={codeClass}>{children}</code> : <code className="compact-md-code">{children}</code>,
      blockquote: ({ children }) => <blockquote className="compact-md-quote">{children}</blockquote>,
      hr: () => <hr className="compact-md-hr" />,
      table: ({ children }) => <div className="compact-md-table-wrap"><table className="compact-md-table">{children}</table></div>,
      img,
      a: link,
    };
  }, [inline, t]);

  if (!normalized) return null;
  if (isPlainTextMarkdown(normalized)) {
    return inline
      ? <span className={cn('compact-md is-inline is-plain', className)}>{normalized}</span>
      : <div className={cn('compact-md is-plain', className)}>{normalized}</div>;
  }

  return inline ? (
    <span className={cn('compact-md is-inline', className)}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml urlTransform={safeCompactUrl} components={components}>
        {normalized}
      </ReactMarkdown>
    </span>
  ) : (
    <div className={cn('compact-md', className)}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml urlTransform={safeCompactUrl} components={components}>
        {normalized}
      </ReactMarkdown>
    </div>
  );
});
