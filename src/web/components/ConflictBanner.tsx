import { useMutation } from "@tanstack/react-query";
import { Bot, Code, Terminal, TriangleAlert } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { post } from "../api.ts";
import { showToast, tracked } from "../toast.ts";

/** Give the user ways to resolve a branch conflict in their local tools or with a coding agent. */
export function ConflictBanner({
  children,
  actions,
  path,
  files,
  where,
  editorTitle = `Open ${where}`,
  prompt,
}: {
  children: ReactNode;
  actions?: ReactNode;
  path: string | null;
  files?: string[];
  where: string;
  editorTitle?: string;
  prompt: string;
}) {
  const [shown, setShown] = useState<string | null>(null);
  const open = useMutation({
    mutationFn: (target: "editor" | "terminal") =>
      tracked(
        () => post("/api/open", { path, target, files: target === "editor" ? files : undefined }),
        `Opening ${path} in the ${target}`,
        `Opened ${path} in the ${target}`,
      ),
  });
  const copy = async () => {
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(prompt);
        showToast("success", "Copied a prompt for an agent to resolve the conflicts");
        return;
      }
    } catch {
      // Clipboard access can be denied or unavailable on a paired device.
    }
    setShown(prompt);
  };

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-warn/30 bg-warn/10 p-3 text-sm">
      <TriangleAlert className="size-4 shrink-0 text-warn" />
      <span className="min-w-0 flex-1 wrap-anywhere">{children}</span>
      {actions}
      {path && (
        <>
          <Button
            variant="outline"
            size="sm"
            disabled={open.isPending}
            title={editorTitle}
            onClick={() => open.mutate("editor")}
          >
            <Code /> Editor
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={open.isPending}
            title={`Open ${where}`}
            onClick={() => open.mutate("terminal")}
          >
            <Terminal /> Terminal
          </Button>
        </>
      )}
      <Button
        variant="outline"
        size="sm"
        title="Copy a prompt for a coding agent to resolve the conflicts"
        onClick={copy}
      >
        <Bot /> Copy AI prompt
      </Button>

      <Dialog open={shown !== null} onOpenChange={(next) => !next && setShown(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Prompt to resolve the conflicts</DialogTitle>
            <DialogDescription>The browser did not allow copying it; select it and copy it yourself.</DialogDescription>
          </DialogHeader>
          <textarea
            readOnly
            value={shown ?? ""}
            rows={8}
            aria-label="Prompt to resolve the conflicts"
            onFocus={(event) => event.currentTarget.select()}
            className="w-full resize-none rounded-lg border bg-background p-2 font-mono text-xs"
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}
