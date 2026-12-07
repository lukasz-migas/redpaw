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
  test: { include: ["tests/**/*.test.ts"] },
});
