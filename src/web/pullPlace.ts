/**
 * The place the user had in the changed files of a pull request: the file, the line at the top of
 * the page and which changes were shown. Kept in this browser for the newest few pull requests, and
 * good only for the head commit it was saved at, since a push moves the lines.
 */

import type { DiffScope } from "./components/PullFiles.tsx";

/** A line of a diff; LEFT for a removed line, numbered on the old side, as in review threads. */
export interface PlaceLine {
  side: "LEFT" | "RIGHT";
  number: number;
}

export interface PullPlace {
  /** The head commit of the pull request when this was saved. */
  head: string;
  scope: DiffScope;
  path: string;
  /** Whether the diff of the file was open. */
  open: boolean;
  /** Whether the file had GitHub's viewed mark. */
  viewed: boolean;
  /** The line at the top of the page; null at the top of the file or where its diff has no lines, as a picture. */
  line: PlaceLine | null;
}

const PLACES_KEY = "redpaw-pull-places";
/** How many pull requests to keep a place for. */
export const MAX_PLACES = 50;

type Stored = PullPlace & { pull: string };

function readPlaces(): Stored[] {
  try {
    const places: unknown = JSON.parse(localStorage.getItem(PLACES_KEY) ?? "[]");
    return Array.isArray(places) ? places : [];
  } catch {
    return []; // storage can be blocked, or hold something else under the key
  }
}

function pullKey(slug: string, number: number): string {
  return `${slug.toLowerCase()}#${number}`;
}

/** The place saved for a pull request, when it was saved at this head commit. */
export function readPullPlace(slug: string, number: number, head: string): PullPlace | null {
  return readPlaces().find((place) => place.pull === pullKey(slug, number) && place.head === head) ?? null;
}

/** Keep `place` for a pull request instead of its last one, or forget that one with null. */
export function savePullPlace(slug: string, number: number, place: PullPlace | null): void {
  const pull = pullKey(slug, number);
  const others = readPlaces().filter((other) => other.pull !== pull);
  try {
    localStorage.setItem(
      PLACES_KEY,
      JSON.stringify(place ? [{ pull, ...place }, ...others].slice(0, MAX_PLACES) : others),
    );
  } catch {
    // not kept, but the page still works
  }
}

export function sameScope(a: DiffScope, b: DiffScope): boolean {
  return a.kind === b.kind && (a.kind !== "commit" || b.kind !== "commit" || a.sha === b.sha);
}

/** The lines the diff viewer has drawn in `box`, top to bottom in each column. It draws into an open shadow root. */
function drawnLines(box: HTMLElement): { row: HTMLElement; line: PlaceLine }[] {
  return [...box.querySelectorAll("*")]
    .flatMap((element) => [...(element.shadowRoot?.querySelectorAll<HTMLElement>("[data-line][data-line-type]") ?? [])])
    .map((row) => {
      const old = row.dataset.lineType === "change-deletion" || row.closest("[data-deletions]") !== null;
      return { row, line: { side: old ? "LEFT" : "RIGHT", number: Number(row.dataset.line) } };
    });
}

/** The first line in `box` that ends below `edge`, in pixels from the top of the window. */
export function lineAt(box: HTMLElement, edge: number): PlaceLine | null {
  const lines = drawnLines(box);
  const first = (side: PlaceLine["side"]) =>
    lines.find(({ row, line }) => line.side === side && row.getBoundingClientRect().bottom > edge);
  const [left, right] = [first("LEFT"), first("RIGHT")];
  if (!left || !right) return (left ?? right)?.line ?? null;
  // side by side, a row can have a line on both sides, and is then named by the new one
  return left.row.getBoundingClientRect().top < right.row.getBoundingClientRect().top ? left.line : right.line;
}

/**
 * The row of `line` in `box`, or the nearest one after it, else before it, when that line is not
 * shown now, such as an unchanged one that was expanded. Nothing while the diff is not drawn.
 */
export function rowOfLine(box: HTMLElement, line: PlaceLine): HTMLElement | undefined {
  const side = drawnLines(box).filter((each) => each.line.side === line.side);
  return (side.find((each) => each.line.number >= line.number) ?? side.at(-1))?.row;
}
