import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The backend runs on :8787. Proxy API + screenshot requests there in dev so
// the browser only ever talks to the Vite origin (no CORS headaches).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": "http://localhost:8787",
      "/screenshots": "http://localhost:8787",
    },
  },
});
