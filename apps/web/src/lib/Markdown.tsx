"use client";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ScopedAnchor } from "./auth/scoped-tags";
import { safeHref } from "./display";

export function Markdown({ children, testId, prose }: { children: string; testId?: string; prose?: boolean }) {
  return (
    <div data-testid={testId} className={prose ? "ui-prose" : "space-y-2 text-sm text-gray-300 [&_a]:text-white [&_a]:underline [&_code]:rounded-xs [&_code]:bg-gray-800 [&_code]:px-1 [&_li]:ml-4 [&_ol]:list-decimal [&_strong]:text-white [&_table]:w-full [&_td]:border [&_td]:border-gray-800 [&_td]:px-2 [&_th]:border [&_th]:border-gray-800 [&_th]:px-2 [&_ul]:list-disc"}>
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
