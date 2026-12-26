/**
 * Moving through the rows of a list with the keyboard (j and k by default), as on github.com.
 *
 * A list marks the link or button of each row with a `data-row` attribute, whose value is the
 * row's page on GitHub, or "" when it has none. Moving focuses that element, so Enter opens it as
 * a click would; "open on GitHub" opens the page in the attribute of the row focused last. A row
 * with `data-row-align="start"`, such as a file of a pull request, is scrolled to the top.
 */

import { showToast } from "./toast.ts";

/** The row the user moved to last, kept when focus leaves it, so the next move goes on from there. */
let last: HTMLElement | null = null;

/**
 * The index to move to from `current` (-1 for none) by `step` among `count` rows: the first row
 * when none is chosen yet, and no further than either end.
 */
export function stepRow(count: number, current: number, step: 1 | -1): number {
  if (count === 0) return -1;
  if (current < 0) return 0;
  return Math.min(Math.max(current + step, 0), count - 1);
}

/** The rows on the page now, top to bottom, leaving out those of a tab or section that is hidden. */
function visibleRows(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("[data-row]")].filter((row) => row.getClientRects().length > 0);
}

/** The row focused now, or else the one moved to last when it is still shown. */
function currentRow(rows: HTMLElement[]): HTMLElement | null {
  const focused =
    document.activeElement instanceof HTMLElement ? document.activeElement.closest<HTMLElement>("[data-row]") : null;
  if (focused && rows.includes(focused)) return focused;
  return last && rows.includes(last) ? last : null;
}

/** Focus the next row (`step` 1) or the previous one (-1) of the lists on the page. */
export function moveRow(step: 1 | -1): void {
  const rows = visibleRows();
  const current = currentRow(rows);
  focusRow(rows[stepRow(rows.length, current ? rows.indexOf(current) : -1, step)]);
}

/** Make `row` the current one: focus it and scroll it into view. */
export function focusRow(row: HTMLElement | undefined): void {
  if (!row) return;
  last = row;
  row.focus({ preventScroll: true });
  row.scrollIntoView({ block: row.dataset.rowAlign === "start" ? "start" : "nearest" });
}

/** Open the GitHub page of the row focused, or moved to last, in a new tab. */
export function openRowOnGitHub(): void {
  const row = currentRow(visibleRows());
  if (!row) return;
  const url = row.dataset.row;
  if (url) window.open(url, "_blank", "noopener,noreferrer");
  else showToast("info", "This has no page on GitHub");
}

/** The `data-item` of the row focused, or moved to last; null when it has none. */
export function currentRowItem(): string | null {
  return currentRow(visibleRows())?.dataset.item ?? null;
}

/**
 * Move from the row of `item`, which is about to leave its list, to the one after it, or before it
 * at the end. Does nothing when neither that row nor a button beside it is the current one.
 */
export function leaveRow(item: string): void {
  const list = visibleRows().filter((row) => row.dataset.item !== undefined);
  const index = list.findIndex((row) => row.dataset.item === item);
  const row = list[index];
  if (!row || (currentRow(list) !== row && !row.parentElement?.contains(document.activeElement))) return;
  focusRow(list[index + 1] ?? list[index - 1]);
}

/** The row focused, or moved to last, when it links to a pull request page of this app. */
export function currentPullRow(): HTMLElement | null {
  const row = currentRow(visibleRows());
  return row?.matches('[href^="#/pull/"]') ? row : null;
}

/** The GitHub page of the row focused, or moved to last; null when there is none or it has no page. */
export function currentRowUrl(): string | null {
  return currentRow(visibleRows())?.dataset.row || null;
}
