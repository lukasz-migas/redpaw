import { ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * An icon button that opens `href` on GitHub in a new tab: the one look of every "open on GitHub"
 * link of a page header or section. `label` says what opens, for the tooltip and screen readers.
 */
export function GitHubLink({
  href,
  label = "Open on GitHub",
  size = "icon-sm",
  className,
}: {
  href: string;
  label?: string;
  /** "icon-xs" beside a section title, "icon-sm" beside a page title, "icon" in a toolbar. */
  size?: "icon-xs" | "icon-sm" | "icon";
  className?: string;
}) {
  return (
    <Button asChild variant="ghost" size={size} className={className}>
      <a href={href} target="_blank" rel="noreferrer" aria-label={label} title={label}>
        <ExternalLink className="text-muted-foreground group-hover/button:text-foreground" />
      </a>
    </Button>
  );
}
