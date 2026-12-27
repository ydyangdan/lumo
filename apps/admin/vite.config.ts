import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig({
  envDir: "../..",
  plugins: [react()],
  server: { fs: { allow: ["../.."] } },
  build: {
    rollupOptions: {
      output: {
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          if (id.includes("/node_modules/zrender/")) return "zrender";
        },
      },
    },
  },
});
