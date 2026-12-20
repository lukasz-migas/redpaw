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
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {header ?? <h2 className="text-base font-semibold tracking-tight">{title}</h2>}
        {aside}
      </div>
      {children}
    </section>
  );
}
