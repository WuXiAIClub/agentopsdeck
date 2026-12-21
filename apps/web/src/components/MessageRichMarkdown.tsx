import React from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { sourceLink } from '../lib/source-preview';

export default function MessageRichMarkdown({ text, components, remote = false }: { text: string; components: Components; remote?: boolean }) {
  return <ReactMarkdown
    remarkPlugins={[remarkGfm]}
    urlTransform={url => !remote && sourceLink(url, window.location.origin) ? url : defaultUrlTransform(url)}
    components={components}
  >{text}</ReactMarkdown>;
}
