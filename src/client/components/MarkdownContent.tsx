import { isValidElement, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CopyButton } from './CopyButton.js';

const SAFE_URL_RE = /^(https?:|mailto:|\/|#)/i;

function safeUrlTransform(url: string): string {
  const trimmed = url.trim();
  return SAFE_URL_RE.test(trimmed) ? trimmed : '';
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return '';
}

function extractCodeLang(node: ReactNode): string {
  if (!isValidElement<{ className?: string }>(node)) return '';
  const match = /language-([a-z0-9_+-]+)/i.exec(node.props.className ?? '');
  return match?.[1] ?? '';
}

const COMPONENTS: Components = {
  p: ({ children }) => <p className="my-1.5 first:mt-0 last:mb-0">{children}</p>,
  h1: ({ children }) => <h3 className="mt-2.5 mb-1 text-[13px] font-semibold text-slate-800 first:mt-0 dark:text-slate-100">{children}</h3>,
  h2: ({ children }) => <h4 className="mt-2 mb-1 text-xs font-semibold text-slate-800 first:mt-0 dark:text-slate-100">{children}</h4>,
  h3: ({ children }) => <h5 className="mt-2 mb-1 text-xs font-medium text-slate-700 first:mt-0 dark:text-slate-200">{children}</h5>,
  h4: ({ children }) => <h6 className="mt-1.5 mb-0.5 text-[11px] font-medium text-slate-700 first:mt-0 dark:text-slate-200">{children}</h6>,
  ul: ({ children }) => <ul className="my-1.5 list-disc space-y-0.5 pl-4 first:mt-0 last:mb-0">{children}</ul>,
  ol: ({ children }) => <ol className="my-1.5 list-decimal space-y-0.5 pl-4 first:mt-0 last:mb-0">{children}</ol>,
  li: ({ children }) => <li className="leading-relaxed">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="my-1.5 border-l-2 border-slate-300 pl-2.5 text-slate-500 dark:border-slate-600 dark:text-slate-400">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-2 border-slate-200 dark:border-slate-700/50" />,
  a: ({ href, children }) => (
    href
      ? <a href={href} target="_blank" rel="noopener noreferrer" className="text-blue-600 underline decoration-blue-300 underline-offset-2 hover:text-blue-500 dark:text-blue-400 dark:decoration-blue-500/50">{children}</a>
      : <span>{children}</span>
  ),
  table: ({ children }) => (
    <div className="my-2 overflow-x-auto rounded-lg border border-slate-200 bg-white dark:border-slate-700/50 dark:bg-obsidian-800">
      <table className="min-w-full border-collapse text-left text-[11px]">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-slate-50 text-slate-600 dark:bg-obsidian-900 dark:text-slate-300">{children}</thead>,
  th: ({ children }) => <th className="border-b border-slate-200 px-2.5 py-1.5 font-semibold whitespace-nowrap dark:border-slate-700/50">{children}</th>,
  td: ({ children }) => <td className="border-b border-slate-100 px-2.5 py-1.5 align-top font-mono text-[10.5px] last:border-b-0 dark:border-slate-700/40">{children}</td>,
  pre: ({ children }) => {
    const raw = extractText(children).replace(/\n$/, '');
    const lang = extractCodeLang(children);
    return (
      <div className="my-2 overflow-hidden rounded-lg border border-slate-200 bg-slate-50 dark:border-slate-700/50 dark:bg-obsidian-900">
        <div className="flex items-center justify-between border-b border-slate-200/80 px-2.5 py-1 dark:border-slate-700/40">
          <span className="font-mono text-[9px] uppercase tracking-wider text-slate-400 dark:text-slate-500">{lang || 'code'}</span>
          <CopyButton text={raw} className="bg-white dark:bg-obsidian-800" />
        </div>
        <pre className="m-0 max-h-72 overflow-auto p-2.5 font-mono text-[11px] leading-relaxed text-slate-700 dark:text-slate-200">{children}</pre>
      </div>
    );
  },
  code: ({ className, children }) => {
    const isBlock = Boolean(className?.includes('language-')) || (typeof children === 'string' && children.includes('\n'));
    if (isBlock) return <code className={className}>{children}</code>;
    return (
      <code className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[11px] text-slate-800 dark:bg-obsidian-700 dark:text-slate-200">
        {children}
      </code>
    );
  },
};

/** 安全的 Markdown 渲染器（支持 GFM 表格与代码块复制，禁用原始 HTML 以防 XSS）。 */
export function MarkdownContent({ content, className = '' }: { content: string; className?: string }) {
  return (
    <div className={`min-w-0 break-words text-xs leading-relaxed text-slate-700 dark:text-slate-200 ${className}`}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={safeUrlTransform} components={COMPONENTS}>
        {content}
      </ReactMarkdown>
    </div>
  );
}
