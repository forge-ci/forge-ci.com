import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import type { PreviewServer, ViteDevServer } from "vite";

function configureDashboardRoutes(server: PreviewServer | ViteDevServer): void {
  server.middlewares.use((request, _response, next) => {
    const path = request.url?.split("?")[0];
    if (path === "/tenant") request.url = "/tenant.html";
    else if (path === "/v2/operator") request.url = "/operator.html";
    else if (path === "/v2" || path?.startsWith("/v2/") === true) request.url = "/v2.html";
    next();
  });
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "run-explorer-dev-routes",
      configureServer: configureDashboardRoutes,
      configurePreviewServer: configureDashboardRoutes,
    },
  ],
  css: {
    modules: {
      localsConvention: "camelCaseOnly",
      generateScopedName: "[local]__[hash:base64:5]",
    },
  },
  build: {
    target: "es2023",
    sourcemap: false,
    rolldownOptions: {
      input: {
        dashboard: "index.html",
        dashboardSplash: "dashboard-splash.html",
        splash: "splash.html",
        pair: "pair.html",
        runs: "v2.html",
        operator: "operator.html",
        tenant: "tenant.html",
      },
    },
  },
  server: {
    proxy: { "/api": { target: "http://127.0.0.1:8000", changeOrigin: false } },
  },
});
