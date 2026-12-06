/** What's new: one page per change, each with a screenshot or GIF when it has one (see ../whatsNew.ts). */

import { ArrowLeft, ArrowRight, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import type { WhatsNewItem, WhatsNewRelease } from "../whatsNew.ts";
import { PageDots } from "./OnboardingDialog.tsx";

/** The day a release shipped, as the browser writes dates, e.g. "Dec 6, 2026". */
export function releaseDate(id: string): string {
  const date = new Date(`${id}T00:00:00`);
  return Number.isNaN(date.getTime()) ? id : date.toLocaleDateString(undefined, { dateStyle: "medium" });
}

/**
 * Pages through the items of the given releases, newest first. Closing it, from any page, is
 * left to `onClose`, which remembers what was seen.
 */
export function WhatsNewDialog({
  open,
  releases,
  dark,
  onClose,
}: {
  open: boolean;
  releases: WhatsNewRelease[];
  /** The page is dark, which picks the dark screenshot when there is one. */
  dark: boolean;
  onClose: () => void;
}) {
  const pages = releases.flatMap((release) => release.items.map((item) => ({ release: release.id, item })));
  const [step, setStep] = useState(0);
  const last = pages.length - 1;
  const page = pages[Math.min(step, last)];

  // every opening starts at the newest change
  useEffect(() => {
    if (open) setStep(0);
  }, [open]);

  if (!page) return null;
  const go = (next: number) => setStep(Math.max(0, Math.min(last, next)));

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className="overflow-hidden p-0 sm:max-w-2xl"
        onKeyDown={(event) => {
          if (event.key === "ArrowRight") go(step + 1);
          else if (event.key === "ArrowLeft") go(step - 1);
        }}
      >
        <div key={step} className="duration-300 animate-in fade-in-0 slide-in-from-bottom-2">
          <Screenshot item={page.item} dark={dark} />
          <div className="px-6 pt-5 pb-5">
            <p className="flex items-center gap-1.5 text-xs font-medium text-orange-600 dark:text-orange-400">
              <Sparkles className="size-3.5" />
              What's new, {releaseDate(page.release)}
            </p>
            <DialogTitle className="mt-2 text-xl font-semibold tracking-tight">{page.item.title}</DialogTitle>
            <DialogDescription className="mt-1.5 leading-relaxed">{page.item.text}</DialogDescription>
          </div>
        </div>
        <div className="flex items-center gap-3 border-t bg-muted/40 px-6 py-3">
          {pages.length > 1 && <PageDots count={pages.length} current={step} label="What's new pages" onPick={go} />}
          <div className="ml-auto flex gap-2">
            {step > 0 && (
              <Button variant="ghost" onClick={() => go(step - 1)}>
                <ArrowLeft /> Back
              </Button>
            )}
            {step < last ? (
              <Button onClick={() => go(step + 1)}>
                Next <ArrowRight />
              </Button>
            ) : (
              <Button onClick={onClose}>Got it</Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The screenshot or GIF, which opens full size in a new tab; without one, the icon on a warm glow. */
function Screenshot({ item, dark }: { item: WhatsNewItem; dark: boolean }) {
  const src = (dark && item.imageDark) || item.image;
  return (
    <div className="relative aspect-16/10 overflow-hidden border-b bg-linear-to-br from-orange-500/20 via-orange-500/5 to-transparent">
      {src ? (
        <a href={src} target="_blank" rel="noreferrer" title="Open full size" className="block size-full">
          <img src={src} alt={item.title} className="size-full object-cover object-top" />
        </a>
      ) : (
        <div className="flex size-full items-center justify-center">
          <div aria-hidden className="absolute size-32 rounded-full bg-orange-500/30 blur-3xl" />
          <img
            src={dark ? "/favicon.svg" : "/favicon-light.svg"}
            alt=""
            className="relative size-28 drop-shadow-xl motion-safe:animate-[float_6s_ease-in-out_infinite]"
          />
        </div>
      )}
    </div>
  );
}
