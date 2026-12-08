---
status: accepted
date: 2026-12-05
---

# A plain JSON API with a single-page app, on Node with built-in SQLite

The server is a small Hono app exposing a plain JSON API plus one server-sent event stream, and the
UI is a Vite + React single-page app (Tailwind, shadcn/ui, TanStack Query). We chose this over a
full-stack framework because the phone client and any later client talk to the same API, and a
board of cached data feels fastest as a client-rendered app.

## Considered Options

- **Next.js or another server-rendering framework.** Adds server rendering that a local tool does
  not need and ties the UI to the server process.
- **better-sqlite3.** Rejected for Node's built-in `node:sqlite`: a native module is the most common
  reason an `npm install` fails on someone else's machine.
- **Bun.** Installed locally, but Node is what users already have.

## Consequences

- Requires Node 24 or newer.
- Server TypeScript runs directly through Node's type stripping, so server code uses only erasable
  syntax and explicit `.ts` import extensions. Publishing to npm will need a compile step, because
  Node does not strip types inside `node_modules`.
- SQLite is a cache only (ETag responses and the last GitHub snapshot). Settings live in a JSON file
  so they stay readable and hand-editable.
- Each kind of cache entry has an age and a size limit (job and test reports 14 days, ETag
  responses 7, AI summaries 90; the snapshot is kept), applied when the cache opens and hourly on
  a write. Age counts from the last write, or for an ETag response from the last time GitHub
  answered that it had not changed (recorded at most once a day, so polling does not write on
  every read). A failed prune or compaction is logged and never stops the server. The file uses
  incremental auto-vacuum so pruned space goes back to the disk. The
  settings show the size and can clear the cache; settings (`config.json`) and paired devices
  (`remote.json`) are separate files and are never touched by it.
