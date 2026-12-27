import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The share reader is served by Fastify, including outside the website SPA.
// Keep its enhancements self-contained under /share/ and off the main bundle.
export default defineConfig({
  base: "/share/assets/",
  publicDir: "../../packages/web-shared/assets",
  plugins: [react()],
  build: {
    outDir: "../server/dist/share",
    emptyOutDir: true,
    assetsInlineLimit: 0,
    rollupOptions: {
      input: "src/share-viewer.tsx",
      output: {
        entryFileNames: "viewer.js",
        assetFileNames: "[name][extname]",
        inlineDynamicImports: true,
      },
    },
  },
});
