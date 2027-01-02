import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { recipeSource } from "../../fixtures/site/ports.ts";
import { descriptor, future, type Role, root, sha256, type Signer, signed, signerOf, type Target } from "../../release/tuf/metadata.ts";

const repository = path.join(import.meta.dir, "..", "..");
const source = path.join(repository, "fixtures", "site", "recipe");
const recipe = JSON.parse(recipeSource("recipe")) as { readonly id: string; readonly name: string };
const logo = readFileSync(path.join(source, "icon.svg"), "utf8");

const { id, name } = recipe;
const entry = (version: string) => ({ id, version, publisher: { id: "fixture", name: "Fixture" }, sameId: [], name, logo, recipe: JSON.stringify({ ...recipe, name: `${name} ${version}` }) });
const file = (versions: readonly string[], withdrawn: readonly object[] = []) => JSON.stringify({ format: 1, recipes: versions.map(entry), withdrawn });

const states = {
  first: file(["1.0.0"]),
  update: file(["1.0.1"]),
  next: file(["1.0.2"]),
  withdrawn: file([], [{ id, from: "1.0.0", through: "1.0.2", reason: "The test withdraws it." }]),
};

const offlineKey = () => signerOf(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey);
const onlineKey = () => signerOf(generateKeyPairSync("ed25519").privateKey);
const one = (signer: Signer): Role => ({ signers: [signer], threshold: 1 });

const write = (rootFile: string, folder: string) => {
  const owners = [offlineKey(), offlineKey(), offlineKey()] as const;
  const [targets, snapshot, timestamp] = [onlineKey(), onlineKey(), onlineKey()];
  const trusted = signed(root(1, { root: { signers: owners, threshold: 2 }, targets: one(targets), snapshot: one(snapshot), timestamp: one(timestamp) }, future, true), owners.slice(0, 2));
  writeFileSync(rootFile, trusted);
  for (const [at, [state, recipes]] of Object.entries(states).entries()) {
    const version = at + 1;
    const common = { spec_version: "1.0.0", version, expires: future };
    const target: Target = { name: "recipes.json", bytes: new Uint8Array(Buffer.from(recipes)), custom: {} };
    const snapshotText = signed({ _type: "snapshot", ...common, meta: { "targets.json": { version } } }, [snapshot]);
    const metadata = path.join(folder, state, "metadata");
    const files = path.join(folder, state, "targets");
    for (const directory of [metadata, files]) mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(metadata, "1.root.json"), trusted);
    writeFileSync(path.join(metadata, `${version}.targets.json`), signed({ _type: "targets", ...common, targets: { [target.name]: descriptor(target) } }, [targets]));
    writeFileSync(path.join(metadata, `${version}.snapshot.json`), snapshotText);
    writeFileSync(path.join(metadata, "timestamp.json"), signed({ _type: "timestamp", ...common, meta: { "snapshot.json": { version, length: Buffer.byteLength(snapshotText), hashes: { sha256: sha256(snapshotText) } } } }, [timestamp]));
    writeFileSync(path.join(files, `${sha256(target.bytes)}.${target.name}`), target.bytes);
  }
};

const [folder] = process.argv.slice(2);
if (folder === undefined) {
  console.error("Usage: bun scripts/release/test-registry.ts <folder>");
  process.exit(2);
}
if (process.env.CI !== "true") throw new Error("This replaces the root that a test package trusts in the checkout, so it runs only on a disposable CI runner (CI=true).");
write(path.join(repository, "release", "tuf", "fixtures", "registry-root.json"), folder);
console.log(`Signed ${Object.keys(states).join(", ")} in ${folder}, the keys are gone.`);
