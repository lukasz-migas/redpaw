/** The welcome tour: shown once on the first visit, and again from the footer link. */

import {
  ArrowLeft,
  ArrowRight,
  Bell,
  CircleAlert,
  FlaskConical,
  GitCommitHorizontal,
  GitPullRequest,
  GitPullRequestCreate,
  HardDrive,
  KeyRound,
  type LucideIcon,
  Pin,
  Search,
  ShieldCheck,
  Smartphone,
  Sparkles,
  TrainFront,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { APP_NAME } from "../../shared/types.ts";

const SEEN_KEY = "redpaw-onboarded";

/** True once the tour was finished or skipped in this browser. */
export function onboardingSeen(): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === "1";
  } catch {
    return true; // storage blocked: better no tour than a tour on every visit
  }
}

function markSeen(): void {
  try {
    localStorage.setItem(SEEN_KEY, "1");
  } catch {
    // not remembered; the tour shows again next time
  }
}

interface Feature {
  icon: LucideIcon;
  title: string;
  text: string;
}

interface Step {
  title: string;
  lead: string;
  features: Feature[];
}

/** The pages after the welcome page. */
export const STEPS: Step[] = [
  {
    title: "One board for every repo",
    lead: "Local state, pull requests, issues and CI of all your clones, side by side.",
    features: [
      {
        icon: CircleAlert,
        title: "Needs attention",
        text: "Issues assigned to you, review requests, mentions, failing CI and your open pull requests, with forgotten work below.",
      },
      {
        icon: GitCommitHorizontal,
        title: "Uncommitted or unpushed",
        text: "Every clone and worktree with changes that have not left your machine yet.",
      },
      {
        icon: TrainFront,
        title: "Release train",
        text: "What has landed since the last release of each repo, ready to ship.",
      },
      {
        icon: Pin,
        title: "Pinned workflows",
        text: "Keep an eye on the GitHub Actions you care about, and rerun or cancel them.",
      },
    ],
  },
  {
    title: "Do the work, right here",
    lead: "The everyday git and GitHub chores, without switching apps.",
    features: [
      {
        icon: GitPullRequest,
        title: "Review pull requests",
        text: "Checks, conversation and a rich diff on one page. Comment, approve or merge.",
      },
      {
        icon: GitPullRequestCreate,
        title: "Open pull requests",
        text: "Create a pull request straight from a worktree, with a suggested title.",
      },
      {
        icon: FlaskConical,
        title: "Failed tests, not logs",
        text: "Workflow runs show the tests that failed, read from pytest, cargo, vitest and jest output.",
      },
      {
        icon: HardDrive,
        title: "Commit, push and pull",
        text: "In any worktree, or fetch and pull every repo at once from the header.",
      },
    ],
  },
  {
    title: "Little helpers",
    lead: "Small things that save a lot of clicks.",
    features: [
      {
        icon: Search,
        title: "Search everything",
        text: "Press / or Cmd+K to jump to any repo, pull request or commit. Shortcuts are yours to change.",
      },
      {
        icon: Sparkles,
        title: "AI when you ask",
        text: "Summaries of pull requests and failed runs, commit messages and reviews, with Claude or Ollama.",
      },
      {
        icon: Bell,
        title: "Alerts",
        text: "Know when a pinned workflow finishes or a review is requested from you.",
      },
      {
        icon: Smartphone,
        title: "On your phone",
        text: "Pair a phone with a QR code and check in over the local network or Tailscale.",
      },
    ],
  },
];

const PROMISES: { icon: LucideIcon; text: string }[] = [
  { icon: HardDrive, text: "Runs on your machine" },
  { icon: KeyRound, text: "Uses your gh login" },
  { icon: ShieldCheck, text: "Never force-pushes" },
];

/**
 * A short tour of the app: a welcome page with the icon, then a few pages of features.
 *
 * Finishing or closing it marks it as seen in this browser. When no repositories are set up yet,
 * the last button opens the settings instead.
 */
export function OnboardingDialog({
  open,
  dark,
  unconfigured,
  onClose,
  onAddRepos,
}: {
  open: boolean;
  /** The page is dark, which picks the matching icon. */
  dark: boolean;
  /** No repositories are set up yet. */
  unconfigured: boolean;
  onClose: () => void;
  onAddRepos: () => void;
}) {
  const [step, setStep] = useState(0);
  const last = STEPS.length;
  const page = step === 0 ? undefined : STEPS[step - 1];

  // every opening starts at the welcome page
  useEffect(() => {
    if (open) setStep(0);
  }, [open]);

  const close = () => {
    markSeen();
    onClose();
  };
  const finish = () => {
    close();
    if (unconfigured) onAddRepos();
  };
  const go = (next: number) => setStep(Math.max(0, Math.min(last, next)));

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] grid-rows-[minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:max-w-2xl"
        onKeyDown={(event) => {
          if (event.key === "ArrowRight") go(step + 1);
          else if (event.key === "ArrowLeft") go(step - 1);
        }}
      >
        <div
          key={step}
          className="relative overflow-y-auto px-4 pt-8 pb-4 sm:min-h-[26rem] sm:px-6 duration-300 animate-in fade-in-0 slide-in-from-bottom-2"
        >
          {page ? <Features step={page} /> : <Welcome dark={dark} />}
        </div>
        <div className="relative flex flex-wrap items-center gap-3 border-t bg-muted/40 px-4 py-3 sm:px-6">
          <PageDots count={last + 1} current={step} label="Tour pages" onPick={go} />
          <div className="ml-auto flex gap-2">
            {step === 0 ? (
              <Button variant="ghost" onClick={close}>
                Skip
              </Button>
            ) : (
              <Button variant="ghost" onClick={() => go(step - 1)}>
                <ArrowLeft /> Back
              </Button>
            )}
            {step < last ? (
              <Button onClick={() => go(step + 1)}>
                {step === 0 ? "Take the tour" : "Next"} <ArrowRight />
              </Button>
            ) : (
              <Button onClick={finish}>{unconfigured ? "Add your repositories" : "Go to the board"}</Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** One dot per page, the current one long and in the orange of the icon; a dot jumps to its page. */
export function PageDots({
  count,
  current,
  label,
  onPick,
}: {
  count: number;
  current: number;
  label: string;
  onPick: (index: number) => void;
}) {
  return (
    <div className="flex gap-1.5" role="tablist" aria-label={label}>
      {Array.from({ length: count }, (_, index) => (
        <button
          // biome-ignore lint/suspicious/noArrayIndexKey: the pages are fixed
          key={index}
          type="button"
          role="tab"
          aria-selected={index === current}
          aria-label={`Page ${index + 1} of ${count}`}
          onClick={() => onPick(index)}
          className={cn(
            "h-1.5 rounded-full transition-colors",
            index === current ? "w-6 bg-brand" : "w-1.5 bg-foreground/20 hover:bg-foreground/40",
          )}
        />
      ))}
    </div>
  );
}

function Welcome({ dark }: { dark: boolean }) {
  return (
    <div className="flex flex-col items-center text-center">
      <img src={dark ? "/favicon.svg" : "/favicon-light.svg"} alt="" className="mb-6 size-32" />
      <DialogTitle className="text-2xl font-semibold tracking-tight">All your repos on one local board</DialogTitle>
      <DialogDescription className="mt-3 max-w-md text-balance">
        {APP_NAME} is a local-first dashboard for many git repos at once. Every clone, worktree, pull request, issue and
        CI run you care about, in one calm view.
      </DialogDescription>
      <ul className="mt-6 flex flex-wrap justify-center gap-x-6 gap-y-2">
        {PROMISES.map(({ icon: Icon, text }) => (
          <li key={text} className="flex items-center gap-2 text-xs text-muted-foreground">
            <Icon className="size-3.5" />
            {text}
          </li>
        ))}
      </ul>
      <a
        href="https://lukasz-migas.github.io/redpaw/guides/#first-repo"
        target="_blank"
        rel="noreferrer"
        className="mt-3 inline-flex min-h-11 items-center text-sm underline underline-offset-4 hover:text-primary"
      >
        Add your first repo (guide)
      </a>
    </div>
  );
}

function Features({ step }: { step: Step }) {
  return (
    <div>
      <DialogTitle className="text-xl font-semibold tracking-tight">{step.title}</DialogTitle>
      <DialogDescription className="mt-1.5">{step.lead}</DialogDescription>
      <ul className="mt-5 grid gap-3 sm:grid-cols-2">
        {step.features.map(({ icon: Icon, title, text }) => (
          <li key={title} className="flex gap-3 rounded-xl border bg-card/60 p-3">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
              <Icon className="size-4" />
            </span>
            <span>
              <span className="block text-sm font-medium">{title}</span>
              <span className="block text-xs leading-relaxed text-muted-foreground">{text}</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
