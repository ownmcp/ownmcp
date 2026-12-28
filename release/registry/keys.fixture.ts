import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { canonical, type Json, root, type Signer, signerOf } from "../tuf/metadata.ts";
import { bytesOf, sourceFile, stateIn } from "./bytes.ts";
import { join } from "./root.ts";

export type Pair = { readonly pem: string; readonly private: KeyObject; readonly signer: Signer };

const pairOf = ({ publicKey, privateKey }: { readonly publicKey: KeyObject; readonly privateKey: KeyObject }): Pair => ({ pem: publicKey.export({ format: "pem", type: "spki" }).toString(), private: privateKey, signer: signerOf(privateKey) });

export const offlineKey = () => pairOf(generateKeyPairSync("ec", { namedCurve: "P-256" }));
export const onlineKey = () => pairOf(generateKeyPairSync("ed25519"));

export type Ring = { readonly root: readonly [Pair, Pair, Pair]; readonly recipes: Pair; readonly freshness: Pair };

export const ringOf = (): Ring => ({ root: [offlineKey(), offlineKey(), offlineKey()], recipes: onlineKey(), freshness: onlineKey() });

export const rootBody = (version: number, ring: Ring, now: number) => {
  const expires = new Date(now);
  expires.setUTCFullYear(expires.getUTCFullYear() + 2);
  const one = ({ signer }: Pair) => ({ signers: [signer], threshold: 1 });
  return root(version, { root: { signers: ring.root.map(({ signer }) => signer), threshold: 2 }, targets: one(ring.recipes), snapshot: one(ring.recipes), timestamp: one(ring.freshness) }, `${expires.toISOString().slice(0, 19)}Z`, true);
};

const signatureOf = (body: Json, pair: Pair) => new Uint8Array(sign("sha256", Buffer.from(canonical(body)), pair.private));

export const rootOf = (version: number, ring: Ring, by: readonly Pair[], now: number, previous?: string) => {
  const body = rootBody(version, ring, now);
  return join(
    body,
    by.map((pair) => signatureOf(body, pair)),
    previous,
  );
};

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
