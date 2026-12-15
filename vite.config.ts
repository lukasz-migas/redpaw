import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import pkg from "./package.json" with { type: "json" };

// The API server runs separately (see src/server/main.ts); in dev, Vite proxies to it.
const apiTarget = `http://127.0.0.1:${process.env.REDPAW_PORT ?? 4317}`;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // the version shown in the footer of the page
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src/web", import.meta.url)) },
  },
  // the Host stays the page's own, which the server compares with the Origin of a request
  server: { proxy: { "/api": { target: apiTarget, changeOrigin: false } } },
  // Git integration tests create many repositories and compete for processes in parallel. GitHub
  // writes are not spaced in tests (src/server/github.ts), which send many to a fake GitHub.
  test: {
    include: ["tests/**/*.test.ts"],
    maxWorkers: 4,
    testTimeout: 20_000,
    env: { REDPAW_WRITE_SPACING_MS: "0" },
  },
});
