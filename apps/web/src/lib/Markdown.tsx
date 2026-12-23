"use client";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ScopedAnchor } from "./auth/scoped-tags";
import { safeHref } from "./display";

export function Markdown({ children, testId }: { children: string; testId?: string }) {
  return (
    <div data-testid={testId} className="ui-prose">
      <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml urlTransform={(u) => safeHref(u) ?? ""} components={{
        table: ({ children }) => <div className="overflow-x-auto"><table>{children}</table></div>,
        a: ({ href, children: c }) => { const s = safeHref(href); return s ? <ScopedAnchor href={s} target="_blank" rel="noopener noreferrer" data-testid="markdown-link">{c}</ScopedAnchor> : <span>{c}</span>; },
        img: ({ alt }) => <span className="text-muted-foreground">[{alt || "image"}]</span>,
      }}>
        {children}
      </ReactMarkdown>
    </div>
  );
}
