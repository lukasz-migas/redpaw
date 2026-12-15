import { describe, expect, it } from "vitest";
import { fuzzyScore, matchMentions, mentionAt } from "../src/shared/mentions.ts";
import type { Mention } from "../src/shared/types.ts";

describe("mentionAt", () => {
  const at = (text: string) => mentionAt(text, text.length);

  it("finds a # at the start, after a space and after an opening bracket", () => {
    expect(at("#")).toEqual({ start: 0, end: 1, query: "" });
    expect(at("Fixes #12")).toEqual({ start: 6, end: 9, query: "12" });
    expect(at("see (#cra")).toEqual({ start: 5, end: 9, query: "cra" });
    expect(at("line\n#par")).toEqual({ start: 5, end: 9, query: "par" });
  });

  it("ignores a # inside a word, a heading after its space and a second #", () => {
    expect(at("abc#12")).toBeNull();
    expect(at("# Title")).toBeNull();
    expect(at("## ")).toBeNull();
    expect(at("##")).toBeNull();
    expect(at("#12 done")).toBeNull();
  });

  it("ends the query at the caret and the replacement at the end of the reference", () => {
    expect(mentionAt("see #12 later", 7)).toEqual({ start: 4, end: 7, query: "12" });
    expect(mentionAt("Fix #123 today", 6)).toEqual({ start: 4, end: 8, query: "1" });
    expect(mentionAt("Fix (#123), then #456", 6)).toEqual({ start: 5, end: 9, query: "" });
    expect(mentionAt("Fix #café, too", 7)).toEqual({ start: 4, end: 9, query: "ca" });
    expect(mentionAt("see #12 later", 3)).toBeNull();
  });
});

describe("fuzzyScore", () => {
  it("ranks a word start above a substring above letters spread out", () => {
    const start = fuzzyScore("par", "Fix log parser") as number;
    const inside = fuzzyScore("par", "Compare runs") as number;
    const spread = fuzzyScore("par", "Pull a request") as number;
    expect(start).toBeGreaterThan(inside);
    expect(inside).toBeGreaterThan(spread);
    expect(fuzzyScore("PAR", "fix log parser")).toBe(start);
  });

  it("prefers a later word start to an earlier substring inside a word", () => {
    expect(fuzzyScore("log", "Catalog the log view")).toBe(1500 - "Catalog the ".length);
  });

  it("needs the letters in order", () => {
    expect(fuzzyScore("brs", "Add branch switching")).not.toBeNull();
    expect(fuzzyScore("srb", "Add branch switching")).toBeNull();
  });
});

describe("matchMentions", () => {
  const mention = (number: number, title: string, state: Mention["state"] = "open"): Mention => ({
    number,
    title,
    kind: "issue",
    state,
  });
  // newest first, as the server sends them
  const mentions = [
    mention(31, "Old crash on startup", "closed"),
    mention(25, "Add linking of issues to PRs"),
    mention(120, "Crash when the log is empty"),
    mention(12, "Branch picker", "merged"),
    mention(3, "Make the board faster"),
  ];
  const numbers = (query: string) => matchMentions(mentions, query).map((found) => found.number);

  it("lists open ones first when nothing is typed, newest first", () => {
    expect(numbers("")).toEqual([25, 120, 3, 31, 12]);
  });

  it("puts numbers that start with the digits first, shortest first", () => {
    expect(numbers("12")).toEqual([12, 120]);
    expect(numbers("3")).toEqual([3, 31]);
  });

  it("matches titles fuzzily, best first, open before closed on a tie", () => {
    expect(numbers("crash")).toEqual([120, 31]);
    expect(numbers("lnkiss")).toEqual([25]);
    expect(numbers("zzz")).toEqual([]);
  });

  it("returns at most the limit", () => {
    expect(matchMentions(mentions, "", 2)).toHaveLength(2);
  });
});
