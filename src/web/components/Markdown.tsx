/** GitHub-flavoured markdown, for pull request descriptions and comments. */

import { type ComponentProps, createContext, useContext, useMemo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/utils";
import { githubMarkdown, isAllowedImageUrl, isAttachmentUrl, type MarkdownNode } from "../../shared/markdown.ts";
import { BoardSlugs } from "../boardSlugs.ts";
import { issueHref } from "../route.ts";

/** The repo ("owner/name") that a bare "#12" in the markdown below it refers to. */
export const MarkdownRepo = createContext<string | null>(null);

const ISSUE_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/;

/**
 * A link: an issue of a repo on the board (as "#12" references become) opens its page in the app,
 * anything else opens in a new tab.
 */
function Link({ node: _node, href, ...props }: ComponentProps<"a"> & { node?: unknown }) {
  const slugs = useContext(BoardSlugs);
  const issue = typeof href === "string" ? ISSUE_URL.exec(href) : null;
  if (issue && slugs.has((issue[1] as string).toLowerCase())) {
    return <a {...props} href={issueHref(issue[1] as string, Number(issue[2]))} />;
  }
  return <a {...props} href={href} target="_blank" rel="noreferrer" />;
}

/** A picture as a link to it, so that nothing is loaded until the reader opens it. */
function ImageLink({ src, alt }: { src: string; alt?: string }) {
  return (
    <a href={src} target="_blank" rel="noreferrer">
      {alt || src}
    </a>
  );
}

const COMPONENTS: Components = {
  a: Link,
  img: ({ node: _node, src, alt, ...props }) =>
    typeof src !== "string" ? null : isAllowedImageUrl(src) ? (
      <img
        {...props}
        // GitHub's own uploads need a login in private repos, so the server fetches those; GitHub's
        // other image hosts are loaded directly, without telling them which page asked
        src={isAttachmentUrl(src) ? `/api/image?url=${encodeURIComponent(src)}` : src}
        alt={alt ?? ""}
        loading="lazy"
        referrerPolicy="no-referrer"
      />
    ) : (
      // a picture on any other host would tell it who read the text and when
      <ImageLink src={src} alt={alt} />
    ),
};

/** The same, with every picture shown as a link to it, so that nothing is loaded. */
const WITHOUT_IMAGES: Components = {
  ...COMPONENTS,
  img: ({ src, alt }) => (typeof src === "string" ? <ImageLink src={src} alt={alt} /> : null),
};

/**
 * Render text written by other people, with mentions and issue references linked and pictures
 * from GitHub shown (pictures on other hosts become links). Raw HTML in it is dropped, not run or shown, so a template's hidden comments stay hidden;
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
