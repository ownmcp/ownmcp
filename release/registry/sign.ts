import { createPrivateKey } from "node:crypto";
import path from "node:path";
import { descriptor, type Json, sha256, type Signer, signed, signerOf } from "../tuf/metadata.ts";
import { bytesOf, sourceFile, stateIn } from "./bytes.ts";
import { checkChain } from "./root.ts";
import { baseOf, clean, type Document, freshnessDays, isReadable, isWhole, type OnlineRole, place, rootsIn, type Served, servedIn, servedRoots, sizeLimit, targetName } from "./site.ts";

const day = 86_400_000;
const recipesDays = 365;
const warnings = { recipes: 60, root: 120 } as const;

const expiresIn = (now: number, days: number) => `${new Date(now + days * day).toISOString().slice(0, 19)}Z`;
const daysLeft = (now: number, { signed: { expires } }: Document) => (Date.parse(expires) - now) / day;

const authorized = (root: Document, role: OnlineRole, { keyid }: Signer) => {
  const named = root.signed.roles?.[role];
  if (named === undefined || named.threshold !== 1 || !named.keyids.includes(keyid)) throw new Error(`The root ${root.signed.version} does not name this key for ${role}.`);
};

const timestampOf = (snapshot: string, snapshotVersion: number, version: number, signer: Signer, now: number) => {
  const meta: Json = { "snapshot.json": { version: snapshotVersion, length: Buffer.byteLength(snapshot), hashes: { sha256: sha256(snapshot) } } };
  return signed({ _type: "timestamp", spec_version: "1.0.0", version, expires: expiresIn(now, freshnessDays), meta }, [signer]);
};

const versionAt = (now: number) => Math.floor(now / 1000);

const checkOrder = ({ timestamp, snapshot, targets }: Served, version: number) => {
  const highest = Math.max(timestamp.signed.version, snapshot.signed.version, targets.signed.version);
  if (highest >= version) {
    throw new Error(`The served version ${highest} is not lower than this second, ${version}, and a device takes only a higher number. Check the clock of the runner. When it is right, the served number lies in the future: wait until the clock has passed it, or replace the key that signed it with a new root.`);
  }
};

export type Keys = { readonly recipes: Signer; readonly freshness: Signer };
export type Release = { readonly tree: string; readonly registry: string; readonly sha256: string; readonly base: string; readonly keys: Keys; readonly now: number };

export class Stale extends Error {}

export const release = async ({ tree, registry, sha256: expected, base, keys, now }: Release) => {
  const state = await stateIn(registry);
  if (state === undefined) throw new Error(`${registry} has no ${sourceFile}.`);
  const recipes = bytesOf(state);
  if (sha256(recipes) !== expected) throw new Error(`The reviewed commit gives a ${targetName} with the SHA-256 ${sha256(recipes)}, and the build reported ${expected}.`);
  if (recipes.byteLength > sizeLimit) throw new Error(`${targetName} has ${recipes.byteLength} bytes, above the limit of ${sizeLimit} bytes.`);
  if ((await baseOf(tree)) !== base) throw new Stale("Another release was served after the build of this one.");
  const roots = path.join(registry, "roots");
  const reviewed = await rootsIn(roots);
  const root = reviewed.at(-1);
  if (root === undefined) throw new Error(`${roots} has no root.`);
  checkChain(reviewed.map(({ text }) => text));
  if (daysLeft(now, root) <= 0) throw new Error(`The root ${root.signed.version} expired on ${root.signed.expires}.`);
  authorized(root, "targets", keys.recipes);
  authorized(root, "snapshot", keys.recipes);
  authorized(root, "timestamp", keys.freshness);
  const version = versionAt(now);
  const served = await servedIn(tree).catch(() => undefined);
  if (served !== undefined && isReadable(served, root)) checkOrder(served, version);
  const common = { spec_version: "1.0.0", expires: expiresIn(now, recipesDays) };
  const targets = signed({ _type: "targets", ...common, version, targets: { [targetName]: descriptor({ name: targetName, bytes: recipes, custom: {} }) } }, [keys.recipes]);
  const snapshot = signed({ _type: "snapshot", ...common, version, meta: { "targets.json": { version } } }, [keys.recipes]);
  await clean(tree, [root]);
  await place(tree, {
    recipes,
    metadata: {
      ...Object.fromEntries(reviewed.map(({ name, text }) => [name, text])),
      [`${version}.targets.json`]: targets,
      [`${version}.snapshot.json`]: snapshot,
      "timestamp.json": timestampOf(snapshot, version, version, keys.freshness, now),
    },
  });
};

export const renew = async (tree: string, registry: string, freshness: Signer, now: number) => {
  const reviewed = await rootsIn(path.join(registry, "roots"));
  checkChain(reviewed.map(({ text }) => text));
  const [served, roots] = await Promise.all([servedIn(tree), servedRoots(tree)]);
  const root = roots.at(-1);
  if (served === undefined || root === undefined) throw new Error("No release is served yet.");
  authorized(root, "timestamp", freshness);
  if (!(await isWhole(tree, reviewed))) throw new Error("The served tree is not one that a release signed.");
  const { snapshot, timestamp } = served;
  if (daysLeft(now, timestamp) <= 0) throw new Error(`The served timestamp.json expired on ${timestamp.signed.expires}. A release signs a new one.`);
  const version = versionAt(now);
  checkOrder(served, version);
  await place(tree, { metadata: { "timestamp.json": timestampOf(snapshot.text, snapshot.signed.version, version, freshness, now) } });
};

export const expiring = async (tree: string, now: number): Promise<ReadonlyArray<string>> => {
  const [served, roots] = await Promise.all([servedIn(tree), servedRoots(tree)]);
  const root = roots.at(-1);
  if (served === undefined || root === undefined) throw new Error("No release is served yet.");
  const left = [
    { name: "targets.json", days: daysLeft(now, served.targets), least: warnings.recipes },
    { name: "snapshot.json", days: daysLeft(now, served.snapshot), least: warnings.recipes },
    { name: root.name, days: daysLeft(now, root), least: warnings.root },
  ];
  return left.filter(({ days, least }) => days < least).map(({ name, days, least }) => `${name} has ${Math.floor(days)} days left, fewer than ${least}.`);
};

const keyFrom = (name: string) => {
  const pem = process.env[name];
  if (pem === undefined || pem === "") throw new Error(`${name} is empty.`);
  return signerOf(createPrivateKey(pem));
};

if (import.meta.main) {
  const [command, tree, registry, expected, base] = process.argv.slice(2);
  if (command === "release" && tree !== undefined && registry !== undefined && expected !== undefined && base !== undefined) {
    const keys = { recipes: keyFrom("REGISTRY_RECIPES_KEY"), freshness: keyFrom("REGISTRY_FRESHNESS_KEY") };
    const state = await release({ tree, registry, sha256: expected, base, keys, now: Date.now() }).then(
      () => "signed",
      (error: unknown) => {
        if (!(error instanceof Stale)) throw error;
        console.error(error.message);
        return "stale";
      },
    );
    console.log(`state=${state}`);
  } else if (command === "renew" && tree !== undefined && registry !== undefined) {
    await renew(tree, registry, keyFrom("REGISTRY_FRESHNESS_KEY"), Date.now());
  } else if (command === "expiry" && tree !== undefined) {
    const lines = await expiring(tree, Date.now());
    for (const text of lines) console.error(text);
    process.exitCode = lines.length === 0 ? 0 : 1;
  } else {
    console.error("Usage: bun release/registry/sign.ts release <served tree> <registry repository at the reviewed commit> <SHA-256 from the build> <base from the build>\n       bun release/registry/sign.ts renew <served tree> <registry repository at main>\n       bun release/registry/sign.ts expiry <served tree>");
    process.exitCode = 2;
  }
}
