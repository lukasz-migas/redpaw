/** A markdown text box with Write and Preview tabs, as on GitHub. */

import { type ComponentProps, type KeyboardEvent, type Ref, useContext, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { TEXTAREA } from "./form.tsx";
import { Markdown, MarkdownRepo } from "./Markdown.tsx";
import { MentionTextarea } from "./MentionTextarea.tsx";

/** How `text` will look once posted, or a note that there is nothing to show. */
export function MarkdownPreview({ text, images = true }: { text: string; images?: boolean }) {
  return (
    <div className="min-h-24 rounded-lg border px-3 py-2">
      {text.trim() ? (
        <Markdown text={text} images={images} />
      ) : (
        <p className="text-sm text-muted-foreground">Nothing to preview.</p>
      )}
    </div>
  );
}

/**
 * A text box for markdown with a Write and a Preview tab. `label` names the box and is shown next
 * to the tabs. Keys pressed anywhere in it (also in the Preview tab) reach `onKeyDown`, so
 * shortcuts like Cmd+Enter work in both. The box stays mounted while previewing, so a `ref` to it
 * can still focus it, which switches back to Write. Pass `images={false}` when a model may have
 * written the text (see `Markdown`). Wrap it in `MarkdownRepo` to link bare "#12" references and to
 * list that repo's issues and pull requests when "#" is typed.
 */
export function MarkdownEditor({
  label,
  value,
  onChange,
  onKeyDown,
  images = true,
  className,
  ref,
  ...props
}: Omit<ComponentProps<"textarea">, "value" | "onChange" | "onKeyDown" | "ref"> & {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
  images?: boolean;
  ref?: Ref<HTMLTextAreaElement>;
}) {
  const [preview, setPreview] = useState(false);
  const slug = useContext(MarkdownRepo);
  const box = useRef<HTMLTextAreaElement | null>(null);
  // once the text is cleared (a comment was posted), the next one starts in Write
  useEffect(() => {
    if (value === "") setPreview(false);
  }, [value]);
  const setBox = (node: HTMLTextAreaElement | null) => {
    box.current = node;
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  };
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: only passes on keys pressed in the controls inside
    <div className="space-y-1" onKeyDown={onKeyDown}>
      <div className="flex items-center gap-1">
        <span className="mr-auto text-xs font-medium text-muted-foreground">{label}</span>
        {(["Write", "Preview"] as const).map((name) => (
          <Button
            key={name}
            type="button"
            size="xs"
            variant={(name === "Preview") === preview ? "secondary" : "ghost"}
            aria-pressed={(name === "Preview") === preview}
            onClick={() => {
              setPreview(name === "Preview");
              if (name === "Write") requestAnimationFrame(() => box.current?.focus());
            }}
          >
            {name}
          </Button>
        ))}
      </div>
      {preview && <MarkdownPreview text={value} images={images} />}
      <MentionTextarea
        {...props}
        slug={slug}
        ref={setBox}
        aria-label={label}
        // hidden from sight and from Tab while previewing, but focusable from code, which goes back to Write
        className={cn(TEXTAREA, className, preview && "sr-only")}
        tabIndex={preview ? -1 : props.tabIndex}
        value={value}
        onChange={onChange}
        onFocus={(event) => {
          setPreview(false);
          props.onFocus?.(event);
        }}
      />
    </div>
  );
}
