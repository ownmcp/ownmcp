import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import type { PrivateReceipt, PrivateRecord } from "../../src/bridge/private-record.ts";
import { filesDigest, privatePlaces } from "../../src/bridge/private-start.ts";
import type { Build } from "../../src/version.ts";

export const privateId = "private-notes";
export const [older, newer] = ["0123456789abcdef", "fedcba9876543210"] as const;
export const testedWith: Build = { target: "linux-x86_64", id: "1.0.0" };

export const written = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

export const withGeneration = (installation: string, generation: string, files: Readonly<Record<string, string>>) => {
  const root = privatePlaces(installation, privateId).root(generation);
  for (const [name, text] of Object.entries(files)) written(path.join(root, name), text);
  return root;
};

export const withReceipt = async (installation: string, generation: string, change: Partial<PrivateReceipt> = {}) => {
  const { root, receipt } = privatePlaces(installation, privateId);
  const held: PrivateReceipt = { format: "ownmcp-private-receipt@1", generation, commit: "a".repeat(40), files: await Effect.runPromise(filesDigest(root(generation))), build: testedWith, authority: "unconfined", tools: { read_notes: "read" }, ...change };
  written(receipt(generation), JSON.stringify(held));
};

export const withRecord = (installation: string, change: Partial<PrivateRecord> = {}) =>
  written(privatePlaces(installation, privateId).record, JSON.stringify({ format: "ownmcp-private-bridge@1", id: privateId, selected: older, authority: "unconfined", ...change } satisfies PrivateRecord));
