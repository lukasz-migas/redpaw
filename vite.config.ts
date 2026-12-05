import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The API server runs separately (see src/server/main.ts); in dev, Vite proxies to it.
const apiTarget = `http://127.0.0.1:${process.env.REDPAW_PORT ?? 4317}`;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src/web", import.meta.url)) },
  },
  server: { proxy: { "/api": apiTarget } },
  test: { include: ["tests/**/*.test.ts"] },
});
