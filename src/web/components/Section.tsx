import type { ReactNode } from "react";

/**
 * A titled part of a page, with optional controls on the right of the title. `header`, when given,
 * is drawn in place of the title's heading and brings its own heading.
 */
export function Section({
  title,
  header,
  aside,
  children,
}: {
  title: ReactNode;
  header?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        {header ?? <h2 className="text-sm font-medium text-muted-foreground">{title}</h2>}
        {aside}
      </div>
      {children}
    </section>
  );
}
