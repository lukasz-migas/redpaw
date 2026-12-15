/** Finding the "#" being typed in a text box, and the issues and pull requests it may mean. */

import type { Mention } from "./types.ts";

/**
 * The "#" reference the caret is in, as GitHub reads one: a "#" at the start or after a space or
 * an opening bracket. The query ends at the caret, but the replacement range also includes any
 * word characters after it, so completing a reference in the middle keeps adjacent punctuation.
 */
export function mentionAt(text: string, caret: number): { start: number; end: number; query: string } | null {
  const found = /(?:^|[\s([{])#([^\s#]*)$/.exec(text.slice(0, caret));
  if (!found) return null;
  const query = found[1] ?? "";
  const suffix = /^[\p{L}\p{M}\p{N}_]+/u.exec(text.slice(caret))?.[0] ?? "";
  return { start: caret - query.length - 1, end: caret + suffix.length, query };
}

/**
 * How well `query` matches `text`, ignoring case: higher is better, null when it does not. A
 * substring beats letters spread out, and one at the start of a word beats one inside it. Spread
 * out letters must come in order and score lower the further apart they are.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const needle = query.toLowerCase();
  const haystack = text.toLowerCase();
  if (!needle) return 0;
  const wordStart = (index: number) => index === 0 || !/[\p{L}\p{N}]/u.test(haystack[index - 1] ?? "");
  const at = haystack.indexOf(needle);
  if (at !== -1) {
    // a later substring that starts a word beats an earlier one that does not
    let word = at;
    while (word !== -1 && !wordStart(word)) word = haystack.indexOf(needle, word + 1);
    return word === -1 ? 1000 - Math.min(at, 100) : 1500 - Math.min(word, 100);
  }
  let score = 500;
  let last = -1;
  for (const letter of needle) {
    const index = haystack.indexOf(letter, last + 1);
    if (index === -1) return null;
    if (last !== -1) score -= Math.min(index - last - 1, 20);
    if (wordStart(index)) score += 5;
    last = index;
  }
  return score;
}

/**
 * The best `limit` matches for what follows the "#": every open one first when nothing is typed,
 * numbers that start with the digits typed, then titles that match. `mentions` are newest first,
 * which breaks ties.
 */
export function matchMentions<T extends Mention>(mentions: T[], query: string, limit = 8): T[] {
  const order = new Map(mentions.map((mention, index) => [mention, index]));
  const open = (mention: Mention) => (mention.state === "open" ? 0 : 1);
  if (!query) {
    return [...mentions].sort((a, b) => open(a) - open(b) || (order.get(a) ?? 0) - (order.get(b) ?? 0)).slice(0, limit);
  }
  const byNumber = /^\d+$/.test(query)
    ? mentions
        .filter((mention) => String(mention.number).startsWith(query))
        .sort((a, b) => String(a.number).length - String(b.number).length || b.number - a.number)
    : [];
  const numbered = new Set(byNumber);
  const byTitle = mentions
    .filter((mention) => !numbered.has(mention))
    .map((mention) => ({ mention, score: fuzzyScore(query, mention.title) }))
    .filter((entry): entry is { mention: T; score: number } => entry.score !== null)
    .sort(
      (a, b) =>
        b.score - a.score ||
        open(a.mention) - open(b.mention) ||
        (order.get(a.mention) ?? 0) - (order.get(b.mention) ?? 0),
    )
    .map((entry) => entry.mention);
  return [...byNumber, ...byTitle].slice(0, limit);
}
