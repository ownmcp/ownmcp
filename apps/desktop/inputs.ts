import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";

const file = path.join(import.meta.dirname, "target", "ownmcp-licences", "interface.inputs.json");

export const interfaceInputs = (): readonly string[] => JSON.parse(readFileSync(file, "utf8"));

export const recordInputs: Plugin = {
  name: "ownmcp:inputs",
  generateBundle: (_, bundle) => {
    const inputs = Object.values(bundle).flatMap((output) => (output.type === "chunk" ? Object.keys(output.modules) : []));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(inputs));
  },
};
