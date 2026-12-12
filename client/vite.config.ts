import { defineConfig } from "vite-plus";

export default defineConfig({
  base: "./",
  worker: {
    format: "es",
  },
  build: {
    rollupOptions: {
      input: {
        main: "index.html",
        // Replays flight recordings from problem reports (docs/RECORDING.md).
        replay: "replay.html",
      },
    },
  },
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
