import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const allowed = (process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((h) => h.trim())
  .filter(Boolean);

export default defineConfig({
  plugins: [react()],
  server: {
    host: "0.0.0.0",
    port: Number(process.env.PORT ?? 3000),
    strictPort: true,
    allowedHosts: allowed,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
