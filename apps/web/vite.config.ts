import { defineConfig, loadEnv } from "vite";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
export default defineConfig(({ mode }) => {
  const api = loadEnv(mode, resolve(import.meta.dirname, "../..")).VITE_LUMO_API;
  return {
    envDir: "../..",
    resolve: { dedupe: ["react", "react-dom"] },
    ...(mode === "production"
      ? {
          define: {
            "import.meta.env.VITE_LUMO_API": JSON.stringify(
              process.env.VITE_LUMO_API || "same-origin",
            ),
          },
        }
      : {}),
    plugins: [react()],
    server: {
      fs: { allow: ["../.."] },
      proxy: {
        "^/share(?:/|$)": api && api !== "same-origin" ? api : "http://127.0.0.1:4545",
      },
    },
  };
});
