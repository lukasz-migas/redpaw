import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { openAtLine } from "../api.ts";
import { errorMessage, showToast } from "../toast.ts";
import { CopyButton } from "./ActivityTab.tsx";

/** Show a manifest location and the edit the user can make there. */
export function BumpEdit({
  path,
  file,
  line,
  current,
  suggested,
  instruction,
  missing,
  children,
}: {
  path?: string;
  file: string;
  line: number | null;
  current: string | null;
  suggested: string | null;
  instruction: ReactNode;
  missing: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="space-y-1">
      <div>
        Open <span className="font-mono">{file}</span>
        {line !== null && <span className="font-mono">:{line}</span>} and {instruction}
      </div>
      {suggested ? (
        <div className="flex flex-wrap items-center gap-1.5 break-all font-mono">
          <span className="text-muted-foreground line-through">{current}</span>
          <span aria-hidden>{"->"}</span>
          <span>{suggested}</span>
        </div>
      ) : (
        <>
          {current && <div className="break-all font-mono">{current}</div>}
          <div className="text-muted-foreground">{missing}</div>
        </>
      )}
      <div className="flex flex-wrap gap-1.5">
        {suggested && <CopyButton text={suggested} label="Copy" />}
        {path && (
          <Button
            variant="outline"
            size="xs"
            onClick={() =>
              openAtLine(path, file, line ?? 1).catch((error: unknown) => showToast("error", errorMessage(error)))
            }
          >
            <ExternalLink /> Open in editor
          </Button>
        )}
        {children}
      </div>
    </div>
  );
}

const LOCK_COMMAND: Record<string, string> = { "uv.lock": "uv lock", "package-lock.json": "npm install" };

/** Commands for updating the repo's existing lockfiles after the edit. */
export function BumpLockNotes({ files }: { files: string[] }) {
  return files.map((file) => (
    <div key={file}>
      Then run <span className="font-mono">{LOCK_COMMAND[file] ?? file}</span> to update {file}.
    </div>
  ));
}
