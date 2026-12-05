/** GitHub-flavoured markdown, for pull request descriptions and comments. */

import { createContext, useContext, useMemo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/utils";
import { githubMarkdown, isAttachmentUrl, type MarkdownNode } from "../../shared/markdown.ts";

/** The repo ("owner/name") that a bare "#12" in the markdown below it refers to. */
export const MarkdownRepo = createContext<string | null>(null);

const COMPONENTS: Components = {
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
  img: ({ node: _node, src, alt, ...props }) =>
    typeof src === "string" ? (
      <img
        {...props}
        // GitHub's own uploads need a login in private repos, so the server fetches those; any
        // other picture is loaded from its host, without telling it which page asked
        src={isAttachmentUrl(src) ? `/api/image?url=${encodeURIComponent(src)}` : src}
        alt={alt ?? ""}
        loading="lazy"
        referrerPolicy="no-referrer"
      />
    ) : null,
};

/** The same, with every picture shown as a link to it, so that nothing is loaded. */
const WITHOUT_IMAGES: Components = {
  ...COMPONENTS,
  img: ({ src, alt }) =>
    typeof src === "string" ? (
      <a href={src} target="_blank" rel="noreferrer">
        {alt || src}
      </a>
    ) : null,
};

/**
 * Render text written by other people, with mentions and issue references linked and pictures
 * shown. Raw HTML in it is dropped, not run or shown, so a template's hidden comments stay hidden;
 * the look comes from the `.markdown` rules in index.css. Pass `images={false}` for text a model
 * wrote: a picture's address could carry what the model read to another server.
 */
export function Markdown({ text, className, images = true }: { text: string; className?: string; images?: boolean }) {
  const slug = useContext(MarkdownRepo);
  const plugins = useMemo(() => [remarkGfm, () => (tree: MarkdownNode) => githubMarkdown(tree, slug)], [slug]);
  return (
    <div className={cn("markdown", className)}>
      <ReactMarkdown remarkPlugins={plugins} components={images ? COMPONENTS : WITHOUT_IMAGES} skipHtml>
        {text}
      </ReactMarkdown>
    </div>
  );
}
