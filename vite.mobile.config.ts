import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import fs from "node:fs";

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "rename-mobile-index-html",
      closeBundle() {
        const outDir = path.resolve(__dirname, "dist-mobile");
        const src = path.join(outDir, "index.mobile.html");
        const dest = path.join(outDir, "index.html");
        if (fs.existsSync(src)) {
          fs.renameSync(src, dest);
        }
      },
    },
  ],
  resolve: {
    alias: [
      {
        find: /.*components\/Cosmetic3DModal$/,
        replacement: path.resolve(__dirname, "src/mobile/stubs/Cosmetic3DModal.tsx"),
      },
      {
        find: /.*viewer3d\/prefetch$/,
        replacement: path.resolve(__dirname, "src/mobile/stubs/prefetch.ts"),
      },
    ],
  },
  clearScreen: false,
  build: {
    outDir: "dist-mobile",
    emptyOutDir: true,
    target: "es2020",
    cssCodeSplit: true,
    rollupOptions: {
      input: path.resolve(__dirname, "index.mobile.html"),
    },
  },
  server: {
    port: 1420,
    strictPort: true,
  },
});
