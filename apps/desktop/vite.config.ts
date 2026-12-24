import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { recordInputs } from "./inputs.ts";

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig(({ mode }) => {
  const variant = mode === "gate" ? "" : ".off";
  return {
    plugins: [tailwindcss(), ...(mode === "gate" ? [] : [recordInputs])],
    resolve: {
      alias: {
        $lib: local("./src/lib"),
        "#gate": local(`./src/effect/gate${variant}.ts`),
        "#fixtures": local(`./src/effect/fixtures${variant}.ts`),
      },
    },
    clearScreen: false,
    server: { port: 1420, strictPort: true },
    preview: { port: 4173, strictPort: true },
    build: {
      target: "es2022",
      outDir: mode === "gate" ? "dist-gate" : "dist",
      emptyOutDir: true,
      rollupOptions: mode === "gate" ? { input: { main: local("./index.html"), scene: local("./scene.html") } } : {},
    },
  };
});
