/**
 * The diff of a picture: the one image when it was added or deleted, and for a changed picture
 * four ways to compare: side by side, a swipe slider, onion skin and the pixels that differ. An
 * SVG can also be shown as its text diff.
 */

import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react";
import { Segmented } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";
import { imageType, isSvg } from "../../shared/files.ts";

type Mode = "side" | "swipe" | "onion" | "difference";

const MODE_LABEL: Record<Mode, string> = {
  side: "Side by side",
  swipe: "Swipe",
  onion: "Onion skin",
  difference: "Difference",
};

/** Pictures larger than this (in pixels) are not compared pixel by pixel; it would freeze the page. */
const MAX_DIFFERENCE_PIXELS = 16_000_000;
/** A channel must change by more than this (of 255) for a pixel to count as changed. */
const PIXEL_THRESHOLD = 16;

/** A checkerboard behind the picture, so transparent parts show as transparent. */
const CHECKERBOARD: CSSProperties = {
  backgroundImage:
    "conic-gradient(rgb(128 128 128 / 0.2) 25%, transparent 0 50%, rgb(128 128 128 / 0.2) 0 75%, transparent 0)",
  backgroundSize: "16px 16px",
};

export interface LoadedImage {
  /** An object URL of the fetched picture, for `<img>` only (see `src`). */
  url: string;
  /**
   * The server address the picture was fetched from. A link opens this, never `url`: a blob: page
   * has the app's origin, so an SVG with a script would run as the app, while the server sends the
   * picture with a sandboxing Content-Security-Policy.
   */
  src: string;
  bytes: number;
  width: number;
  height: number;
}

type ImageState =
  | { status: "none" }
  | { status: "loading" }
  | { status: "missing" }
  | { status: "error"; error: string }
  | { status: "ready"; image: LoadedImage };

/** "4.2 KB" */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Fetch a picture from the server and read its size; nothing when `src` is null. */
function useImage(src: string | null): ImageState {
  const [state, setState] = useState<ImageState>({ status: src ? "loading" : "none" });
  useEffect(() => {
    if (!src) {
      setState({ status: "none" });
      return;
    }
    setState({ status: "loading" });
    const abort = new AbortController();
    let url: string | null = null;
    // an answer that arrives after the address changed is dropped
    const settle = (next: ImageState) => {
      if (!abort.signal.aborted) setState(next);
    };
    (async () => {
      const response = await fetch(src, { signal: abort.signal });
      if (response.status === 404) return settle({ status: "missing" });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        return settle({ status: "error", error: body?.error ?? `${response.status} ${response.statusText}` });
      }
      const blob = await response.blob();
      url = URL.createObjectURL(blob);
      const element = new Image();
      element.src = url;
      await element.decode();
      settle({
        status: "ready",
        image: { url, src, bytes: blob.size, width: element.naturalWidth, height: element.naturalHeight },
      });
    })().catch((error: unknown) => {
      settle({ status: "error", error: error instanceof Error ? error.message : "The picture could not be read" });
    });
    return () => {
      abort.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [src]);
  return state;
}

function describe(image: LoadedImage): string {
  return `${image.width} x ${image.height}, ${formatBytes(image.bytes)}`;
}

/** One picture with its label, size and a checkerboard behind it. */
function Single({ label, state }: { label: string; state: ImageState }) {
  return (
    <figure className="min-w-0 space-y-1">
      <figcaption className="text-xs text-muted-foreground">
        {label}
        {state.status === "ready" && `, ${describe(state.image)}`}
      </figcaption>
      {state.status === "ready" ? (
        <a href={state.image.src} target="_blank" rel="noreferrer" title="Open at full size">
          <img
            src={state.image.url}
            alt={label}
            className="max-h-[32rem] max-w-full rounded border object-contain"
            style={CHECKERBOARD}
          />
        </a>
      ) : (
        <p className="text-xs text-muted-foreground">
          {state.status === "loading"
            ? "Reading picture"
            : state.status === "error"
              ? state.error
              : state.status === "missing"
                ? "Not there"
                : "None"}
        </p>
      )}
    </figure>
  );
}

/** Two pictures stacked in one frame the size of the larger, each drawn at its own size, top left. */
function Stack({
  before,
  after,
  children,
  beforeStyle,
}: {
  before: LoadedImage;
  after: LoadedImage;
  children?: ReactNode;
  beforeStyle: CSSProperties;
}) {
  const width = Math.max(before.width, after.width);
  const height = Math.max(before.height, after.height);
  const place = (image: LoadedImage): CSSProperties => ({
    position: "absolute",
    left: 0,
    top: 0,
    width: `${(image.width / width) * 100}%`,
    height: `${(image.height / height) * 100}%`,
  });
  return (
    <div
      className="relative max-h-[32rem] overflow-hidden rounded border"
      style={{ ...CHECKERBOARD, width: `min(${width}px, 100%)`, aspectRatio: `${width} / ${height}` }}
    >
      <img src={after.url} alt="After" style={place(after)} />
      <img src={before.url} alt="Before" style={{ ...place(before), ...beforeStyle }} />
      {children}
    </div>
  );
}

/** A slider from 0 to 100 under a stacked view. */
function Slider({
  value,
  onChange,
  left,
  right,
}: {
  value: number;
  onChange: (value: number) => void;
  left: string;
  right: string;
}) {
  return (
    <label className="flex items-center gap-2 text-xs text-muted-foreground">
      {left}
      <input
        type="range"
        min={0}
        max={100}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        className="w-48 accent-foreground"
      />
      {right}
    </label>
  );
}

/** Changed pixels in magenta over a faint copy of the new picture; the share of pixels that changed. */
export function differencePixels(before: ImageData, after: ImageData, out: ImageData): number {
  const { width, height } = out;
  let changed = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const inBefore = x < before.width && y < before.height;
      const inAfter = x < after.width && y < after.height;
      const b = (y * before.width + x) * 4;
      const a = (y * after.width + x) * 4;
      let differs = inBefore !== inAfter;
      if (inBefore && inAfter) {
        for (let c = 0; c < 4 && !differs; c += 1) {
          differs = Math.abs((before.data[b + c] ?? 0) - (after.data[a + c] ?? 0)) > PIXEL_THRESHOLD;
        }
      }
      if (differs) {
        changed += 1;
        out.data.set([255, 0, 255, 255], i);
      } else if (inAfter) {
        const grey = ((after.data[a] ?? 0) + (after.data[a + 1] ?? 0) + (after.data[a + 2] ?? 0)) / 3;
        out.data.set([grey, grey, grey, (after.data[a + 3] ?? 0) * 0.25], i);
      }
    }
  }
  return width * height === 0 ? 0 : changed / (width * height);
}

function pixelsOf(image: HTMLImageElement): ImageData {
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("This browser cannot compare pictures");
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, canvas.width, canvas.height);
}

async function decoded(url: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

function Difference({ before, after }: { before: LoadedImage; after: LoadedImage }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [share, setShare] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const width = Math.max(before.width, after.width);
  const height = Math.max(before.height, after.height);
  const tooLarge = width * height > MAX_DIFFERENCE_PIXELS;
  useEffect(() => {
    if (tooLarge) return;
    let cancelled = false;
    Promise.all([decoded(before.url), decoded(after.url)])
      .then(([old, current]) => {
        const target = canvas.current;
        const context = target?.getContext("2d");
        if (cancelled || !target || !context) return;
        target.width = width;
        target.height = height;
        const out = context.createImageData(width, height);
        const result = differencePixels(pixelsOf(old), pixelsOf(current), out);
        context.putImageData(out, 0, 0);
        setShare(result);
      })
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)));
    return () => {
      cancelled = true;
    };
  }, [before.url, after.url, width, height, tooLarge]);
  if (tooLarge)
    return <p className="text-xs text-muted-foreground">These pictures are too large to compare pixel by pixel.</p>;
  if (error) return <p className="text-xs text-bad">{error}</p>;
  return (
    <div className="space-y-1">
      <canvas
        ref={canvas}
        className="max-h-[32rem] max-w-full rounded border"
        style={{ ...CHECKERBOARD, width: `min(${width}px, 100%)` }}
      />
      <p className="text-xs text-muted-foreground">
        {share === null
          ? "Comparing"
          : share === 0
            ? "No pixel changed visibly; only the file did."
            : `${(share * 100).toFixed(share < 0.01 ? 2 : 1)}% of the pixels changed (in magenta).`}
      </p>
    </div>
  );
}

/** The diff of one picture. `before` and `after` are addresses of the two versions, null for a side that does not exist. */
export function ImageDiff({ before, after }: { before: string | null; after: string | null }) {
  const old = useImage(before);
  const current = useImage(after);
  const [mode, setMode] = useState<Mode>("side");
  const [position, setPosition] = useState(50);
  const both =
    old.status === "ready" && current.status === "ready" ? { before: old.image, after: current.image } : null;

  if (!both || mode === "side") {
    return (
      <div className="space-y-3 p-3">
        {both && <ModePicker mode={mode} onChange={setMode} />}
        <div className={cn("grid gap-3", before && after && "md:grid-cols-2")}>
          {before && <Single label={after ? "Before" : "Deleted"} state={old} />}
          {after && <Single label={before ? "After" : "Added"} state={current} />}
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-3 p-3">
      <ModePicker mode={mode} onChange={setMode} />
      <p className="text-xs text-muted-foreground">
        Before {describe(both.before)}, after {describe(both.after)}
      </p>
      {mode === "swipe" && (
        <>
          <Stack {...both} beforeStyle={{ clipPath: `inset(0 ${100 - position}% 0 0)` }}>
            <div className="absolute inset-y-0 w-px bg-bad" style={{ left: `${position}%` }} />
          </Stack>
          <Slider value={position} onChange={setPosition} left="After" right="Before" />
        </>
      )}
      {mode === "onion" && (
        <>
          <Stack {...both} beforeStyle={{ opacity: (100 - position) / 100 }} />
          <Slider value={position} onChange={setPosition} left="Before" right="After" />
        </>
      )}
      {mode === "difference" && <Difference {...both} />}
    </div>
  );
}

function ModePicker({ mode, onChange }: { mode: Mode; onChange: (mode: Mode) => void }) {
  return (
    <Segmented
      label="Comparison"
      value={mode}
      options={(Object.entries(MODE_LABEL) as [Mode, string][]).map(([value, label]) => ({ value, label }))}
      onChange={onChange}
    />
  );
}

/**
 * The diff of a file: the picture diff for an image, the text diff (from `text`) for anything
 * else, and a choice between the two for an SVG.
 */
export function PictureOrText({
  file,
  before,
  after,
  text,
}: {
  file: string;
  before: string | null;
  after: string | null;
  text: () => ReactNode;
}) {
  const [asText, setAsText] = useState(false);
  if (!imageType(file)) return <>{text()}</>;
  if (!isSvg(file)) return <ImageDiff before={before} after={after} />;
  return (
    <div>
      <div className="px-3 pt-2">
        <Segmented
          label="View"
          value={asText}
          options={[
            { value: false, label: "Picture" },
            { value: true, label: "Text" },
          ]}
          onChange={setAsText}
        />
      </div>
      {asText ? text() : <ImageDiff before={before} after={after} />}
    </div>
  );
}
