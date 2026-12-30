import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  resolve: {
    dedupe: ["react", "react-dom"],
  },
  server: {
    port: 3000,
    open: true,
    proxy: {
      // In dev, forward /api/* to the Express proxy server
      "/api": {
        target: "http://localhost:3001",
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: "node",
    // Vercel runs the tests with the production variables set. Without these
    // blanks, a test can spend real API money or use up the live rate limits.
    env: {
      ANTHROPIC_API_KEY: "",
      GOOGLE_PLACES_API_KEY: "",
      UPSTASH_REDIS_REST_URL: "",
      UPSTASH_REDIS_REST_TOKEN: "",
      CRON_SECRET: "",
      VITE_SUPABASE_URL: "",
      VITE_SUPABASE_ANON_KEY: "",
    },
  },
});
