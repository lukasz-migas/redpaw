import type { ReactNode } from "react";

/**
 * A titled part of a page, with optional controls on the right of the title. A text title is the
 * section's heading; any other title is drawn as given and brings its own heading.
 */
export function Section({ title, aside, children }: { title: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        {typeof title === "string" ? <h2 className="text-sm font-medium text-muted-foreground">{title}</h2> : title}
        {aside}
      </div>
      {children}
    </section>
  );
}
