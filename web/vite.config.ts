/// <reference types="vitest/config" />
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The Host header is passed through unchanged: the API refuses writes whose Origin differs from it.
const api = { target: "http://127.0.0.1:3000", changeOrigin: false };

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [react()],
  server: { port: 5173, strictPort: true, proxy: { "/api": api, "/health": api } },
  build: { outDir: "../public", emptyOutDir: true },
  test: { environment: "jsdom", setupFiles: ["./test/setup.ts"] },
});
