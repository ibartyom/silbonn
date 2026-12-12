import path from "path";
import { fileURLToPath } from "url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss(), viteSingleFile()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
  server: {
    /*
     * The dev server is also opened through a proxied preview host in the
     * sandbox (https://<port>-<sandbox>.e2b.app). Vite's host allow-list rejects
     * any unknown origin with a 403, which shows up as a blank preview, so the
     * sandbox domains are permitted explicitly here.
     */
    allowedHosts: [".e2b.app", "localhost", "127.0.0.1"],
    host: "0.0.0.0",
  },
});
