import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

const canonical = (value: Json): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as { readonly [key: string]: Json }).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`;
};

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

const names = ["root1", "root2", "root3", "root4", "targets", "snapshot", "timestamp", "timestamp2", "releases", "rogue"] as const;
type Name = (typeof names)[number];

type Signer = { readonly keyid: string; readonly key: Json; readonly private: KeyObject };

const keyObject = (publicKey: KeyObject, extra: Readonly<Record<string, Json>> = {}): Json => ({
  keytype: "ed25519",
  scheme: "ed25519",
  keyval: { public: Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("hex") },
  ...extra,
});

const signerOf = (privateKey: KeyObject, extra: Readonly<Record<string, Json>> = {}): Signer => {
  const key = keyObject(createPublicKey(privateKey), extra);
  return { keyid: sha256(canonical(key)), key, private: privateKey };
};

const loadKeys = (directory: string): Record<Name, Signer> => {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return Object.fromEntries(
    names.map((name) => {
      const file = path.join(directory, `${name}.pem`);
      if (!existsSync(file)) writeFileSync(file, generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
      return [name, signerOf(createPrivateKey(readFileSync(file)))];
    }),
  ) as Record<Name, Signer>;
};

type Role = { readonly signers: readonly Signer[]; readonly threshold: number };

const signed = (body: Json, signers: readonly Signer[]) => {
  const bytes = Buffer.from(canonical(body));
  return `${JSON.stringify({ signed: body, signatures: signers.map((signer) => ({ keyid: signer.keyid, sig: sign(null, bytes, signer.private).toString("hex") })) }, null, 2)}\n`;
};

const future = "2100-01-01T00:00:00Z";
const past = "2001-01-01T00:00:00Z";

const root = (version: number, roles: Readonly<Record<"root" | "targets" | "snapshot" | "timestamp", Role>>, expires = future): Json => {
  const all = Object.values(roles).flatMap((role) => role.signers);
  return {
    _type: "root",
    spec_version: "1.0.0",
    consistent_snapshot: false,
    version,
    expires,
    keys: Object.fromEntries(all.map((signer) => [signer.keyid, signer.key])),
    roles: Object.fromEntries(Object.entries(roles).map(([name, role]) => [name, { keyids: [...new Set(role.signers.map((signer) => signer.keyid))], threshold: role.threshold }])),
  };
};

type Target = { readonly name: string; readonly bytes: Uint8Array; readonly custom: Readonly<Record<string, Json>> };

const descriptor = (target: Target, lengthDelta = 0): Json => ({
  length: target.bytes.length + lengthDelta,
  hashes: { sha256: sha256(target.bytes) },
  custom: target.custom,
});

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
console.log(`Wrote fixtures to ${output}`);
