import { RegistryEntry } from "@ownmcp.dev/format/registry";
import { Schema } from "effect";
import type { RecipeCopy } from "../src/recipe-file.ts";
import { entryOf } from "./stand-in-registry.ts";

export const copyNamed = (name: string): RecipeCopy => {
  const entry = Schema.decodeUnknownSync(RegistryEntry)(entryOf("1.0.4", { name }));
  return { format: 1, line: 1, sites: [{ id: entry.id, name, tools: { whoami: "read" }, held: { line: 1, withdrawn: false, entry } }] };
};
