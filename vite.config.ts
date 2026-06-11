import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": r("./src"),
      // next/* + next-auth shims so the ported pages resolve unchanged.
      "next/link": r("./src/shims/next-link.tsx"),
      "next/navigation": r("./src/shims/next-navigation.ts"),
      "next/image": r("./src/shims/next-image.tsx"),
      "next-auth/react": r("./src/shims/next-auth-react.tsx"),
    },
  },
  build: {
    rollupOptions: {
      output: {
        // Heavy libs used by several lazy pages get one shared chunk each, so
        // the browser downloads them once instead of re-bundled per page.
        manualChunks(id: string) {
          if (!id.includes("node_modules")) return undefined;
          if (/node_modules\/(recharts|victory-vendor|d3-[^/]+)\//.test(id)) return "recharts";
          if (/node_modules\/(@tiptap|prosemirror-[^/]+)\//.test(id)) return "tiptap";
          if (id.includes("node_modules/papaparse/")) return "papaparse";
          return undefined;
        },
      },
    },
  },
});
