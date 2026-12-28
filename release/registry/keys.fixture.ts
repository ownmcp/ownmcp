import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { root, type Signer, signed, signerOf } from "../tuf/metadata.ts";
import { bytesOf, sourceFile, stateIn } from "./bytes.ts";

export type Pair = { readonly pem: string; readonly private: KeyObject; readonly signer: Signer };

export const newKey = (): Pair => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { pem: publicKey.export({ format: "pem", type: "spki" }).toString(), private: privateKey, signer: signerOf(privateKey) };
};

export type Ring = { readonly root: Pair; readonly recipes: Pair; readonly freshness: Pair };

export const ringOf = (): Ring => ({ root: newKey(), recipes: newKey(), freshness: newKey() });

export const rootBody = (version: number, ring: Ring, now: number) => {
  const expires = new Date(now);
  expires.setUTCFullYear(expires.getUTCFullYear() + 2);
  const one = ({ signer }: Pair) => ({ signers: [signer], threshold: 1 });
  return root(version, { root: one(ring.root), targets: one(ring.recipes), snapshot: one(ring.recipes), timestamp: one(ring.freshness) }, `${expires.toISOString().slice(0, 19)}Z`, true);
};

export const rootOf = (version: number, ring: Ring, now: number, before = ring.root) => signed(rootBody(version, ring, now), [...new Set([ring.root, before])].map(({ signer }) => signer));

export const writeRoots = async (directory: string, roots: readonly string[]) => {
  await mkdir(directory, { recursive: true });
  await Promise.all(roots.map((text, index) => writeFile(path.join(directory, `${index + 1}.root.json`), text)));
};

export const writeSource = async (registry: string, reason: string) => {
  await mkdir(registry, { recursive: true });
  await writeFile(path.join(registry, sourceFile), JSON.stringify({ recipes: [], withdrawn: [{ id: "fixture", from: "1.0.0", through: "1.0.3", reason }] }));
  const state = await stateIn(registry);
  if (state === undefined) throw new Error("The source was not written.");
  return bytesOf(state);
};
