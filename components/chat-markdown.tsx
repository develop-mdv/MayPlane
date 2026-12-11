'use client';

import { useLanguage } from '@/components/language';

import { memo, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Element, ElementContent, Root } from 'hast';
import type { ChatMention } from '@/lib/hub';
import {
  chatFileReference,
  proseFileReferences,
} from '@/lib/chat-file-links.mjs';
import { inlineMentionRanges } from '@/lib/chat-references.mjs';
import type { WorkspaceFileReference } from '@/lib/workspace-files';
import { CopyButton } from './hub-ui';
import { MentionTag } from './chat-mentions';

type OpenFile = (file: WorkspaceFileReference) => void;

function fileLink(
  file: WorkspaceFileReference,
  children: ElementContent[],
): Element {
  const path = file.path.split('/').map(encodeURIComponent).join('/');
  return {
    type: 'element',
    tagName: 'a',
    properties: { href: './' + path + (file.line ? `#L${file.line}` : '') },
    children,
  };
}

function decorateText(root: string | undefined, marker: RegExp) {
  function textNodes(value: string, linkPaths: boolean): ElementContent[] {
    const parts: ElementContent[] = [];
    let offset = 0;
    for (const match of value.matchAll(marker)) {
      parts.push(...fileNodes(value.slice(offset, match.index), linkPaths));
      parts.push({
        type: 'element',
        tagName: 'span',
        properties: { dataChatMention: match[1] },
        children: [],
      });
      offset = match.index + match[0].length;
    }
    parts.push(...fileNodes(value.slice(offset), linkPaths));
    return parts;
  }

  function fileNodes(value: string, linkPaths: boolean): ElementContent[] {
    const nodes: ElementContent[] = [];
    let offset = 0;
    for (const { start, label, file } of root && linkPaths
      ? proseFileReferences(value, root)
      : []) {
      nodes.push({ type: 'text', value: value.slice(offset, start) });
      nodes.push(fileLink(file, [{ type: 'text', value: label }]));
      offset = start + label.length;
    }
    nodes.push({ type: 'text', value: value.slice(offset) });
    return nodes;
  }

  function walk(parent: Root | Element, linkPaths: boolean) {
    parent.children = (parent.children as ElementContent[]).flatMap(
      (node): ElementContent[] => {
        if (node.type === 'text') return textNodes(node.value, linkPaths);
        if (node.type !== 'element' || node.tagName === 'pre') return [node];
        const isCode = node.tagName === 'code';
        if (isCode && linkPaths && root && node.children[0]?.type === 'text') {
          const value = node.children[0].value;
          const file =
            value.search(marker) === -1 && chatFileReference(value, root);
          if (file) return [fileLink(file, [node])];
        }
        walk(node, linkPaths && !isCode && node.tagName !== 'a');
        return [node];
      },
    );
  }
  return () => (tree: Root) => walk(tree, true);
}

export const ChatMarkdown = memo(function ChatMarkdown({
  text,
  mentions = [],
  root,
  onOpenFile,
}: {
  text: string;
  mentions?: ChatMention[];
  root?: string;
  onOpenFile?: OpenFile;
}) {
  const { t } = useLanguage();
  const ranges = inlineMentionRanges(text, mentions);
  // Keep mention names out of Markdown parsing, including names with brackets or emphasis.
  let markerId = 0;
  while (text.includes(`\uE000${markerId}m`)) markerId++;
  const prefix = `\uE000${markerId}m`;
  const marker = new RegExp(`${prefix}(\\d+)\uE001`, 'g');
  const source =
    ranges
      .map(
        ({ start }, index) =>
          text.slice(ranges[index - 1]?.end ?? 0, start) +
          prefix +
          index +
          '\uE001',
      )
      .join('') + text.slice(ranges.at(-1)?.end ?? 0);
  const restore = (value: string) =>
    value.replace(marker, (token, index) => ranges[index]?.text ?? token);
  const fileRoot = onOpenFile ? root : undefined;

  function link(href: string | undefined, children: ReactNode, title?: string) {
    const target = href && restore(href);
    if (target && /^(?:https?:\/\/|mailto:)/i.test(target))
      return (
        <a
          href={target}
          title={title}
          target="_blank"
          rel="noopener noreferrer"
        >
          {children}
        </a>
      );
    const file =
      target && chatFileReference(target, fileRoot, { explicit: true });
    if (file && onOpenFile)
      return (
        <button
          type="button"
          className="chat-file-link"
          title={title || target}
          onClick={() => onOpenFile(file)}
        >
          {children}
        </button>
      );
    return <span>{children}</span>;
  }

  const components: Components = {
    a: ({ href, children, title }) => link(href, children, title),
    img: ({ src, alt, title }) =>
      link(
        typeof src === 'string' ? src : undefined,
        restore(alt || t('Image')),
        title,
      ),
    span: ({ node, children }) => {
      const index = node?.properties.dataChatMention;
      const mention =
        typeof index === 'string' ? ranges[Number(index)] : undefined;
      return mention ? (
        <MentionTag mention={mention} />
      ) : (
        <span>{children}</span>
      );
    },
    pre: ({ node }) => {
      const code = node?.children[0];
      if (code?.type !== 'element') return null;
      const content = restore(
        code.children
          .map((child) => (child.type === 'text' ? child.value : ''))
          .join(''),
      ).replace(/\n$/, '');
      const language = String(code.properties.className || '').replace(
        /^language-/,
        '',
      );
      return (
        <div className="code-block">
          <div>
            <span>{language || 'code'}</span>
            <CopyButton value={content} />
          </div>
          <pre>
            <code>{content}</code>
          </pre>
        </div>
      );
    },
    table: ({ node: _node, ...props }) => (
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Allow keyboard scrolling on narrow screens.
      <section className="chat-table" aria-label={t('Table')} tabIndex={0}>
        <table {...props} />
      </section>
    ),
  };

  return (
    <div className="message-text chat-markdown">
      <ReactMarkdown
        skipHtml
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[decorateText(fileRoot, marker)]}
        components={components}
        urlTransform={(url) =>
          /^(?:https?:\/\/|mailto:)/i.test(url) ||
          chatFileReference(url, fileRoot, { explicit: true })
            ? url
            : ''
        }
      >
        {source}
      </ReactMarkdown>
    </div>
  );
});
