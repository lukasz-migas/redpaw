import { describe, expect, it } from "vitest";
import { applyPatch, mergePatches, type SnapshotPatch } from "../src/shared/snapshotPatch.ts";
import type { LocalRepo, RemoteRepo, Snapshot } from "../src/shared/types.ts";

const local = (path: string, name = path) => ({ path, name, worktrees: [] }) as unknown as LocalRepo;
const remote = (slug: string, pullCount = 0) => ({ slug, pullCount }) as RemoteRepo;
const snapshot = {
  viewer: "me",
  local: [local("/a"), local("/b")],
  remote: { "o/a": remote("o/a"), "o/b": remote("o/b") },
} as unknown as Snapshot;

describe("applyPatch", () => {
  it("replaces changed repos and keeps the objects of the rest", () => {
    const next = applyPatch(snapshot, {
      viewer: "you",
      localChanges: { changed: [local("/b", "renamed")] },
      remoteChanges: { changed: { "o/c": remote("o/c") }, removed: ["o/a"] },
    });
    expect(next.viewer).toBe("you");
    expect(next.local).toEqual([local("/a"), local("/b", "renamed")]);
    expect(next.local[0]).toBe(snapshot.local[0]);
    expect(next.remote).toEqual({ "o/b": remote("o/b"), "o/c": remote("o/c") });
    expect(next.remote["o/b"]).toBe(snapshot.remote["o/b"]);
    expect(snapshot.remote["o/a"]).toBeDefined(); // the old snapshot is left alone
  });

  it("follows the paths when they come", () => {
    const next = applyPatch(snapshot, { localChanges: { changed: [local("/c")], paths: ["/c", "/a"] } });
    expect(next.local).toEqual([local("/c"), local("/a")]);
  });
});

describe("mergePatches", () => {
  /** Merging must do what applying both in turn does. */
  const same = (first: SnapshotPatch, second: SnapshotPatch) =>
    expect(applyPatch(snapshot, mergePatches(first, second))).toEqual(applyPatch(applyPatch(snapshot, first), second));

  it("keeps the newest value of each part", () => {
    same({ viewer: "x", githubError: "down" }, { viewer: "y" });
    expect(mergePatches({ viewer: "x", githubError: "down" }, { viewer: "y" })).toEqual({
      viewer: "y",
      githubError: "down",
    });
  });

  it("merges clone changes, with the newest order", () => {
    same({ localChanges: { changed: [local("/a", "1")] } }, { localChanges: { changed: [local("/b", "2")] } });
    same(
      { localChanges: { changed: [local("/c")], paths: ["/a", "/b", "/c"] } },
      { localChanges: { changed: [local("/c", "2")] } },
    );
    // a clone added and then removed again is not sent
    const merged = mergePatches(
      { localChanges: { changed: [local("/c")], paths: ["/a", "/b", "/c"] } },
      { localChanges: { changed: [], paths: ["/a", "/b"] } },
    );
    expect(merged.localChanges).toEqual({ changed: [], paths: ["/a", "/b"] });
    same({ localChanges: { changed: [local("/a", "1")] } }, { localChanges: { changed: [], paths: ["/b"] } });
  });

  it("merges GitHub repo changes, a later removal or return winning", () => {
    same(
      { remoteChanges: { changed: { "o/a": remote("o/a", 1) }, removed: [] } },
      { remoteChanges: { changed: {}, removed: ["o/a"] } },
    );
    same(
      { remoteChanges: { changed: {}, removed: ["o/a"] } },
      { remoteChanges: { changed: { "o/a": remote("o/a", 2) }, removed: [] } },
    );
    expect(
      mergePatches(
        { remoteChanges: { changed: {}, removed: ["o/a"] } },
        { remoteChanges: { changed: { "o/a": remote("o/a", 2) }, removed: ["o/b"] } },
      ).remoteChanges,
    ).toEqual({ changed: { "o/a": remote("o/a", 2) }, removed: ["o/b"] });
  });

  it("keeps the changes of a patch the other leaves out", () => {
    same({ remoteChanges: { changed: { "o/c": remote("o/c") }, removed: [] } }, { localChanges: { changed: [] } });
    same({ viewer: "x" }, { localChanges: { changed: [local("/a", "1")] } });
  });
});
