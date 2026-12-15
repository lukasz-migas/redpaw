/**
 * What GitHub adds to markdown and a plain markdown renderer does not: links for @mentions and
 * issue references, and pictures written as HTML `<img>` tags. Works on the parsed tree, before
 * raw HTML is dropped.
 */

/** A node of the markdown syntax tree (mdast), with only the fields used here. */
export interface MarkdownNode {
  type: string;
  value?: string;
  url?: string;
  alt?: string;
  children?: MarkdownNode[];
  data?: { hProperties?: Record<string, unknown> };
}

const ATTACHMENT = /^https:\/\/github\.com\/(?:user-attachments\/assets|[\w.-]+\/[\w.-]+\/assets\/\d+)\/[0-9a-f-]+$/i;

/**
 * True for the address of a file uploaded to an issue or pull request on github.com. In a private
 * repo such a file needs a login, so the page asks its own server for it (`/api/image`).
 */
export function isAttachmentUrl(url: unknown): url is string {
  return typeof url === "string" && ATTACHMENT.test(url);
}

/**
 * True for a picture in markdown written by other people that the page may load by itself: an
 * upload (fetched through `/api/image`) or an https address on github.com or a githubusercontent.com
 * host. These match `img-src` of the app's Content-Security-Policy (src/server/webApp.ts). Any other
 * address, relative ones included, is shown as a link, so its host does not learn who read the text
 * and when, and the text cannot make the page send requests to its own server.
 */
export function isAllowedImageUrl(url: string): boolean {
  if (isAttachmentUrl(url)) return true;
  let parsed: URL;
  try {
    // the base only gives relative and protocol-relative addresses something to resolve against
    parsed = new URL(url, "http://relative.invalid/");
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.port !== "" || parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  return host === "github.com" || host.endsWith(".githubusercontent.com");
}

// "@name", or "#12" with an optional "owner/repo" in front. A mention followed by a slash is left
// alone: it is far more often an npm scope ("@types/node") than a team.
const REFERENCE = /(?<![\w/.-])@([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?)(?![\w/-])|(?<![\w/])([\w.-]+\/[\w.-]+)?#(\d+)\b/gi;

/** References to issues and PRs in plain text, with bare numbers resolved in the given repo. */
export function issueReferences(text: string, slug: string | null) {
  return Array.from(text.matchAll(REFERENCE)).flatMap((match) => {
    const [label, , repo, number] = match;
    const target = repo ?? slug;
    return target && number ? [{ label, repo: target, number, index: match.index }] : [];
  });
}

/** Split text into plain pieces and links for the mentions and references in it. */
function linkText(text: string, slug: string | null): MarkdownNode[] {
  const nodes: MarkdownNode[] = [];
  let end = 0;
  for (const match of text.matchAll(REFERENCE)) {
    const [whole, user, repo, number] = match;
    const url = user
      ? `https://github.com/${user}`
      : (repo ?? slug) && `https://github.com/${repo ?? slug}/issues/${number}`; // GitHub forwards to the pull request if it is one
    if (!url) continue;
    if (match.index > end) nodes.push({ type: "text", value: text.slice(end, match.index) });
    nodes.push({ type: "link", url, children: [{ type: "text", value: whole }] });
    end = match.index + whole.length;
  }
  if (end < text.length) nodes.push({ type: "text", value: text.slice(end) });
  return nodes;
}

/** The value of one attribute of an HTML tag, or null. */
function attribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag);
  return match ? (match[1] ?? match[2] ?? match[3] ?? "").replaceAll("&amp;", "&") : null;
}

/** The `<img>` tags in a piece of raw HTML, as markdown images. GitHub writes uploads this way. */
function htmlImages(html: string): MarkdownNode[] {
  return (html.match(/<img\s[^>]*>/gi) ?? []).flatMap((tag): MarkdownNode[] => {
    const url = attribute(tag, "src");
    if (!url) return [];
    const width = attribute(tag, "width");
    return [
      {
        type: "image",
        url,
        alt: attribute(tag, "alt") ?? "",
        ...(width && /^\d+$/.test(width) && { data: { hProperties: { width: Number(width) } } }),
      },
    ];
  });
}

/** Parents whose children are blocks, where a picture needs a paragraph around it. */
const BLOCK_PARENTS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);

/**
 * Change a markdown tree in place the way GitHub would show it: link @mentions and "#12" or
 * "owner/repo#12" references (a bare "#12" points into `slug`), and turn `<img>` tags into images.
 * Text that is already a link is left alone, and so is code. Unlike GitHub, this cannot check that
 * a mentioned user or a referenced issue exists.
 */
export function githubMarkdown(tree: MarkdownNode, slug: string | null): void {
  if (!tree.children || tree.type === "link" || tree.type === "linkReference") return;
  tree.children = tree.children.flatMap((child): MarkdownNode[] => {
    if (child.type === "text") return linkText(child.value ?? "", slug);
    if (child.type === "html") {
      const images = htmlImages(child.value ?? "");
      if (images.length === 0) return [child];
      return BLOCK_PARENTS.has(tree.type) ? [{ type: "paragraph", children: images }] : images;
    }
    githubMarkdown(child, slug);
    return [child];
  });
}
