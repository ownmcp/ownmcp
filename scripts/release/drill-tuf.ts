import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { descriptor, future, root, type Signer, sha256, signed, signerOf, type Target } from "../../release/tuf/metadata.ts";

const roles = ["root", "targets", "snapshot", "timestamp"] as const;
type RoleName = (typeof roles)[number];

const keysIn = (directory: string): Record<RoleName, Signer> => {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return Object.fromEntries(
    roles.map((name) => {
      const file = path.join(directory, `${name}.pem`);
      if (!existsSync(file)) writeFileSync(file, generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
      return [name, signerOf(createPrivateKey(readFileSync(file)))];
    }),
  ) as Record<RoleName, Signer>;
};

const writeFile = (file: string, bytes: string | Uint8Array) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, bytes);
};

const minisignKeyId = (text: string) => {
  const raw = Buffer.from(text.split("\n")[1]?.trim() ?? "", "base64");
  if (raw.length !== 42 || raw.subarray(0, 2).toString() !== "Ed") throw new Error("The public key file holds no Ed25519 minisign key.");
  return Buffer.from(raw.subarray(2, 10)).reverse().toString("hex").toUpperCase();
};

const one = (signer: Signer) => ({ signers: [signer], threshold: 1 });

const writeRoot = (keys: Record<RoleName, Signer>, repository: string) => {
  const text = signed(root(1, { root: one(keys.root), targets: one(keys.targets), snapshot: one(keys.snapshot), timestamp: one(keys.timestamp) }), [keys.root]);
  for (const name of ["1.root.json", "root.json"]) writeFile(path.join(repository, "metadata", name), text);
};

const writeTargets = (keys: Record<RoleName, Signer>, repository: string, publicKeyFile: string, packageFile: string, version: string, target: string) => {
  const [system = "", arch = "", kind = ""] = target.split("-");
  const text = Buffer.from(readFileSync(publicKeyFile, "utf8").trim(), "base64").toString();
  const keyId = minisignKeyId(text);
  const updater: Target = { name: "updater/minisign.pub", bytes: Buffer.from(text), custom: { keyId } };
  const release: Target = {
    name: `releases/stable/${system}/${arch}/${kind}/${version}/${path.basename(packageFile)}`,
    bytes: readFileSync(packageFile),
    custom: { channel: "stable", system, arch, kind, version, keyId },
  };
  const targets = signed(
    { _type: "targets", spec_version: "1.0.0", version: 1, expires: future, targets: Object.fromEntries([updater, release].map((target) => [target.name, descriptor(target)])) },
    [keys.targets],
  );
  const snapshot = signed({ _type: "snapshot", spec_version: "1.0.0", version: 1, expires: future, meta: { "targets.json": { version: 1 } } }, [keys.snapshot]);
  const timestamp = signed(
    { _type: "timestamp", spec_version: "1.0.0", version: 1, expires: future, meta: { "snapshot.json": { version: 1, length: Buffer.byteLength(snapshot), hashes: { sha256: sha256(snapshot) } } } },
    [keys.timestamp],
  );
  writeFile(path.join(repository, "metadata", "targets.json"), targets);
  writeFile(path.join(repository, "metadata", "snapshot.json"), snapshot);
  writeFile(path.join(repository, "metadata", "timestamp.json"), timestamp);
  for (const target of [updater, release]) writeFile(path.join(repository, "targets", ...target.name.split("/")), target.bytes);
  return release.name;
};

if (import.meta.main) {
  const [command, keys, repository, ...rest] = process.argv.slice(2);
  const [publicKeyFile, packageFile, version, target] = rest;
  if (command === "root" && keys !== undefined && repository !== undefined) {
    writeRoot(keysIn(keys), repository);
    console.log(`Wrote the drill root to ${path.join(repository, "metadata", "root.json")}`);
  } else if (command === "targets" && keys !== undefined && repository !== undefined && publicKeyFile !== undefined && packageFile !== undefined && version !== undefined && target !== undefined) {
    console.log(`Signed ${writeTargets(keysIn(keys), repository, publicKeyFile, packageFile, version, target)} in ${repository}`);
  } else {
    console.error(
      "Usage: bun scripts/release/drill-tuf.ts root <key directory> <repository>\n       bun scripts/release/drill-tuf.ts targets <key directory> <repository> <minisign .pub> <package> <version> <system>-<arch>-<kind>",
    );
    process.exitCode = 2;
  }
}
