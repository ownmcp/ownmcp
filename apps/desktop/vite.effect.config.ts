import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const entry = "effect.html";

const asIndex: Plugin = {
  name: "ownmcp-effect-index",
  enforce: "post",
  generateBundle: (_, bundle) => {
    const page = bundle[entry];
    if (page !== undefined) page.fileName = "index.html";
  },
};

export default defineConfig({
  plugins: [tailwindcss(), asIndex],
  resolve: { alias: { $lib: fileURLToPath(new URL("./src/lib", import.meta.url)) } },
  clearScreen: false,
  server: { port: 1421, strictPort: true },
  preview: { port: 4174, strictPort: true },
  build: { target: "es2022", outDir: "dist-effect", emptyOutDir: true, rollupOptions: { input: fileURLToPath(new URL(entry, import.meta.url)) } },
});
