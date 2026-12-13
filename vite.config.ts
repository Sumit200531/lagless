import { defineConfig } from "vite";

// Relative base so the build works at https://<user>.github.io/lagless/ (GitHub Pages serves /docs)
export default defineConfig({
  base: "./",
  build: { outDir: "docs", emptyOutDir: true, target: "es2022" },
});
