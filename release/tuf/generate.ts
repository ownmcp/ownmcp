import { createPrivateKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { descriptor, future, type Json, past, type Role, root, sha256, type Signer, signed, signerOf, type Target } from "./metadata.ts";

const names = ["root1", "root2", "root3", "root4", "targets", "snapshot", "timestamp", "timestamp2", "releases", "rogue"] as const;
const registryNames = ["registryRoot1", "registryRoot2", "registryRoot3", "registryTargets", "registrySnapshot", "registrySnapshot2", "registryTimestamp", "registryTimestamp2"] as const;
type Name = (typeof names)[number] | (typeof registryNames)[number];

const created = (name: Name) => (name.startsWith("registryRoot") ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("ed25519")).privateKey;

const loadKeys = (directory: string): Record<Name, Signer> => {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return Object.fromEntries(
    [...names, ...registryNames].map((name) => {
      const file = path.join(directory, `${name}.pem`);
      if (!existsSync(file)) writeFileSync(file, created(name).export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
      return [name, signerOf(createPrivateKey(readFileSync(file)))];
    }),
  ) as Record<Name, Signer>;
};

const minisignKey = (keyNumber: Buffer) => {
  const keyId = Buffer.from(keyNumber).reverse().toString("hex").toUpperCase();
  const text = `untrusted comment: minisign public key: ${keyId}\n${Buffer.concat([Buffer.from("Ed"), keyNumber, randomBytes(32)]).toString("base64")}\n`;
  return { keyId, bytes: new Uint8Array(Buffer.from(text)) };
};

type Repository = {
  readonly roots: readonly { readonly version: number; readonly text: string }[];
  readonly roles: Readonly<Record<"targets" | "snapshot" | "timestamp", Signer>>;
  readonly top: readonly Target[];
  readonly releases: readonly Target[];
  readonly releasePaths?: readonly string[];
  readonly timestampVersion?: number;
  readonly timestampExpires?: string;
  readonly targetsSigner?: Signer;
  readonly payload?: (target: Target) => Uint8Array;
  readonly releaseLengthDelta?: number;
  readonly snapshotVersion?: number;
};

const write = (directory: string, repository: Repository, keys: Record<Name, Signer>) => {
  rmSync(directory, { recursive: true, force: true });
  const metadata = path.join(directory, "metadata");
  mkdirSync(metadata, { recursive: true });
  for (const { version, text } of repository.roots) writeFileSync(path.join(metadata, `${version}.root.json`), text);
  const last = repository.roots.at(-1);
  if (last !== undefined) writeFileSync(path.join(metadata, "root.json"), last.text);
  const releases = signed(
    { _type: "targets", spec_version: "1.0.0", version: 1, expires: future, targets: Object.fromEntries(repository.releases.map((target) => [target.name, descriptor(target, repository.releaseLengthDelta)])) },
    [keys.releases],
  );
  const targets = signed(
    {
      _type: "targets",
      spec_version: "1.0.0",
      version: 1,
      expires: future,
      targets: Object.fromEntries(repository.top.map((target) => [target.name, descriptor(target)])),
      delegations: {
        keys: { [keys.releases.keyid]: keys.releases.key },
        roles: [{ name: "releases", keyids: [keys.releases.keyid], threshold: 1, paths: repository.releasePaths ?? ["releases/*"], terminating: true }],
      },
    },
    [repository.targetsSigner ?? repository.roles.targets],
  );
  const snapshot = signed({ _type: "snapshot", spec_version: "1.0.0", version: repository.snapshotVersion ?? 1, expires: future, meta: { "targets.json": { version: 1 }, "releases.json": { version: 1 } } }, [
    repository.roles.snapshot,
  ]);
  const timestamp = signed(
    {
      _type: "timestamp",
      spec_version: "1.0.0",
      version: repository.timestampVersion ?? 5,
      expires: repository.timestampExpires ?? future,
      meta: { "snapshot.json": { version: repository.snapshotVersion ?? 1, length: Buffer.byteLength(snapshot), hashes: { sha256: sha256(snapshot) } } },
    },
    [repository.roles.timestamp],
  );
  writeFileSync(path.join(metadata, "releases.json"), releases);
  writeFileSync(path.join(metadata, "targets.json"), targets);
  writeFileSync(path.join(metadata, "snapshot.json"), snapshot);
  writeFileSync(path.join(metadata, "timestamp.json"), timestamp);
  for (const target of [...repository.top, ...repository.releases]) {
    const file = path.join(directory, "targets", ...target.name.split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, repository.payload?.(target) ?? target.bytes);
  }
};

type Registry = {
  readonly roots: readonly { readonly version: number; readonly text: string }[];
  readonly versions: Readonly<Record<"targets" | "snapshot" | "timestamp", number>>;
  readonly signers: Readonly<Record<"targets" | "snapshot" | "timestamp", Signer>>;
  readonly recipes: string;
  readonly length?: number;
};

const writeRegistry = (directory: string, { roots, versions, signers, recipes, length }: Registry) => {
  rmSync(directory, { recursive: true, force: true });
  const metadata = path.join(directory, "metadata");
  const files = path.join(directory, "targets");
  mkdirSync(metadata, { recursive: true });
  mkdirSync(files, { recursive: true });
  const bytes = new Uint8Array(Buffer.from(recipes));
  const target: Target = { name: "recipes.json", bytes, custom: {} };
  const common = { spec_version: "1.0.0", expires: future };
  const targets = signed({ _type: "targets", ...common, version: versions.targets, targets: { [target.name]: descriptor(target, length === undefined ? 0 : length - bytes.length) } }, [signers.targets]);
  const snapshot = signed({ _type: "snapshot", ...common, version: versions.snapshot, meta: { "targets.json": { version: versions.targets } } }, [signers.snapshot]);
  const timestamp = signed(
    { _type: "timestamp", ...common, version: versions.timestamp, meta: { "snapshot.json": { version: versions.snapshot, length: Buffer.byteLength(snapshot), hashes: { sha256: sha256(snapshot) } } } },
    [signers.timestamp],
  );
  for (const { version, text } of roots) writeFileSync(path.join(metadata, `${version}.root.json`), text);
  writeFileSync(path.join(metadata, `${versions.targets}.targets.json`), targets);
  writeFileSync(path.join(metadata, `${versions.snapshot}.snapshot.json`), snapshot);
  writeFileSync(path.join(metadata, "timestamp.json"), timestamp);
  writeFileSync(path.join(files, `${sha256(bytes)}.${target.name}`), bytes);
};

const [keysDirectory, output] = process.argv.slice(2);
if (keysDirectory === undefined || output === undefined) {
  console.error("Usage: bun release/tuf/generate.ts <private key directory outside the repository> <fixture directory>");
  process.exit(2);
}
const keys = loadKeys(keysDirectory);
const offline = (...signers: Signer[]): Role => ({ signers, threshold: 2 });
const one = (signer: Signer): Role => ({ signers: [signer], threshold: 1 });

const rootOne = root(1, { root: offline(keys.root1, keys.root2, keys.root3), targets: one(keys.targets), snapshot: one(keys.snapshot), timestamp: one(keys.timestamp) });
const first = { version: 1, text: signed(rootOne, [keys.root1, keys.root2]) };
const rootTwo = root(2, { root: offline(keys.root1, keys.root2, keys.root3), targets: one(keys.targets), snapshot: one(keys.snapshot), timestamp: one(keys.timestamp2) }, past);
const second = { version: 2, text: signed(rootTwo, [keys.root1, keys.root2]) };
const rootThree = root(3, { root: offline(keys.root2, keys.root3, keys.root4), targets: one(keys.targets), snapshot: one(keys.snapshot), timestamp: one(keys.timestamp2) });
const third = { version: 3, text: signed(rootThree, [keys.root1, keys.root2, keys.root4]) };
const duplicate = signerOf(keys.root2.private, { "x-ownmcp-copy": 1 });
const rootDuplicate = root(2, { root: { signers: [keys.root2, duplicate, keys.root3], threshold: 2 }, targets: one(keys.targets), snapshot: one(keys.snapshot), timestamp: one(keys.timestamp) });
const duplicated = { version: 2, text: signed(rootDuplicate, [keys.root1, keys.root2, duplicate]) };

const updater = minisignKey(Buffer.from("0102030405060708", "hex"));
const other = minisignKey(Buffer.from("1112131415161718", "hex"));
const updaterTarget: Target = { name: "updater/minisign.pub", bytes: updater.bytes, custom: { keyId: updater.keyId } };
const release = (version: string, custom: Readonly<Record<string, Json>> = {}): Target => ({
  name: `releases/stable/linux/x86_64/deb/${version}/OwnMCP_${version}_amd64.deb`,
  bytes: new Uint8Array(Buffer.from(`synthetic OwnMCP ${version} amd64 package\n`)),
  custom: { channel: "stable", system: "linux", arch: "x86_64", kind: "deb", version, keyId: updater.keyId, ...custom },
});
const releases = [release("0.2.0"), release("0.3.0", { arch: "aarch64" }), release("0.4.0", { keyId: other.keyId })];
const roles = { targets: keys.targets, snapshot: keys.snapshot, timestamp: keys.timestamp };
const rotated = { targets: keys.targets, snapshot: keys.snapshot, timestamp: keys.timestamp2 };
const base: Repository = { roots: [first], roles, top: [updaterTarget], releases };

mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, "root.json"), first.text);
write(path.join(output, "current"), base, keys);
write(path.join(output, "expired"), { ...base, timestampExpires: past }, keys);
write(path.join(output, "rollback"), { ...base, timestampVersion: 4 }, keys);
write(path.join(output, "chain"), { ...base, roots: [first, second, third], roles: rotated, timestampVersion: 1 }, keys);
write(path.join(output, "chain-expired"), { ...base, roots: [first, second, third], roles: rotated, timestampVersion: 1, timestampExpires: past }, keys);
write(path.join(output, "gap"), { ...base, roots: [first, third], roles: rotated, timestampVersion: 1 }, keys);
write(path.join(output, "duplicate-signer"), { ...base, roots: [first, duplicated] }, keys);
write(path.join(output, "duplicate-expired"), { ...base, roots: [first, duplicated], timestampExpires: past }, keys);
write(path.join(output, "long-length"), { ...base, releaseLengthDelta: 1 }, keys);
write(path.join(output, "snapshot-5"), { ...base, snapshotVersion: 5 }, keys);
write(path.join(output, "wrong-key"), { ...base, targetsSigner: keys.rogue }, keys);
write(path.join(output, "mislabeled-key"), { ...base, top: [{ ...updaterTarget, custom: { keyId: other.keyId } }] }, keys);
write(path.join(output, "delegated-key"), { ...base, top: [], releases: [...releases, updaterTarget], releasePaths: ["releases/*", "updater/*"] }, keys);
write(
  path.join(output, "changed-digest"),
  { ...base, payload: (target) => (target.name.startsWith("releases/") ? new Uint8Array(Buffer.from(Buffer.from(target.bytes).toString().replace("package", "packagf"))) : target.bytes) },
  keys,
);

const registrySigners = { targets: keys.registryTargets, snapshot: keys.registrySnapshot, timestamp: keys.registryTimestamp };
const registryRoot = (version: number, signers: typeof registrySigners, by: readonly Signer[]) => ({
  version,
  text: signed(
    root(version, { root: offline(keys.registryRoot1, keys.registryRoot2, keys.registryRoot3), targets: one(signers.targets), snapshot: one(signers.snapshot), timestamp: one(signers.timestamp) }, future, true),
    by,
  ),
});
const quorum = [keys.registryRoot1, keys.registryRoot3];
const timestampReplaced = { ...registrySigners, timestamp: keys.registryTimestamp2 };
const snapshotReplaced = { ...registrySigners, snapshot: keys.registrySnapshot2 };
const registryFirst = registryRoot(1, registrySigners, quorum);
const recipes = '{"format":1,"recipes":[],"withdrawn":[]}\n';
const news = '{"format":1,"recipes":[],"withdrawn":[{"id":"fixture","from":"1.0.0","through":"1.0.3","reason":"Synthetic: Zoë’s entry"}]}\n';
const registry: Registry = { roots: [registryFirst], versions: { targets: 1, snapshot: 1000, timestamp: 1000 }, signers: registrySigners, recipes };
const next = { targets: 2, snapshot: 1001, timestamp: 1001 };

writeFileSync(path.join(output, "registry-root.json"), registryFirst.text);
writeRegistry(path.join(output, "registry-first"), registry);
writeRegistry(path.join(output, "registry-news"), { ...registry, versions: next, recipes: news });
writeRegistry(path.join(output, "registry-large"), { ...registry, versions: next, recipes: news, length: 4_000_001 });
writeRegistry(path.join(output, "registry-timestamp-key"), { ...registry, roots: [registryFirst, registryRoot(2, timestampReplaced, quorum)], versions: { targets: 1, snapshot: 1000, timestamp: 2 }, signers: timestampReplaced });
writeRegistry(path.join(output, "registry-snapshot-key"), { ...registry, roots: [registryFirst, registryRoot(2, snapshotReplaced, quorum)], versions: { targets: 1, snapshot: 3, timestamp: 1001 }, signers: snapshotReplaced });
writeRegistry(path.join(output, "registry-one-signature"), { ...registry, roots: [registryFirst, registryRoot(2, timestampReplaced, [keys.registryRoot1])], versions: { ...next, timestamp: 1002 }, signers: timestampReplaced });
console.log(`Wrote fixtures to ${output}`);
