import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  server: {
    port: 5173,
    proxy: {
      "/ws": {
        target: "ws://127.0.0.1:4747",
        ws: true,
      },
    },
  },
  optimizeDeps: {
    exclude: ["canvaskit-wasm"],
  },
});
