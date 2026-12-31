import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { minisignKey, type Signer as PackageSigner } from "../fixtures/synthetic.ts";
import { newKey, type Pair } from "../registry/keys.fixture.ts";
import { descriptor, root, sha256, signed } from "../tuf/metadata.ts";
import { manifestName, packageUrl } from "./addresses.ts";
import type { Keys, Manifest, SignPackage } from "./feed.ts";

export type Ring = { readonly root: Pair; readonly releases: Pair; readonly snapshot: Pair; readonly timestamp: Pair; readonly updater: PackageSigner };

export const ringOf = (before?: Ring): Ring => ({ root: before?.root ?? newKey(), releases: newKey(), snapshot: newKey(), timestamp: newKey(), updater: minisignKey() });
export const keysOf = ({ releases, snapshot, timestamp }: Ring): Keys => ({ releases: releases.signer, snapshot: snapshot.signer, timestamp: timestamp.signer });
export const packageSigner =
  ({ updater }: Ring): SignPackage =>
  async (file) =>
    updater.sign(new Uint8Array(await readFile(file)), path.basename(file));

export const expires = "2029-01-01T00:00:00Z";

export const writeTrust = async (directory: string, rings: readonly Ring[]) => {
  const roots = path.join(directory, "roots");
  await mkdir(roots, { recursive: true });
  for (const [index, ring] of rings.entries()) {
    const [version, before] = [index + 1, rings[index - 1] ?? ring];
    const one = ({ signer }: Pair) => ({ signers: [signer], threshold: 1 });
    const text = signed(root(version, { root: one(ring.root), targets: one(ring.root), snapshot: one(ring.snapshot), timestamp: one(ring.timestamp) }, expires, true), [...new Set([ring.root.signer, before.root.signer])]);
    const updater = `untrusted comment: minisign public key: ${ring.updater.keyId}\n${ring.updater.publicKey}\n`;
    const { keyid, key } = ring.releases.signer;
    const list = {
      _type: "targets",
      spec_version: "1.0.0",
      version,
      expires,
      delegations: { keys: { [keyid]: key }, roles: [{ name: "releases", keyids: [keyid], threshold: 1, paths: ["releases/*"], terminating: true }] },
      targets: { "updater/minisign.pub": descriptor({ name: "updater/minisign.pub", bytes: Buffer.from(updater), custom: { keyId: ring.updater.keyId } }) },
    };
    await writeFile(path.join(roots, `${version}.root.json`), text);
    await writeFile(path.join(roots, `${version}.targets.json`), signed(list, [ring.root.signer]));
    await writeFile(path.join(directory, "minisign.pub"), updater);
    if (version === 1) await writeFile(path.join(directory, "root.json"), text);
  }
};

export const commit = "c".repeat(40);

export const writeFiles = async (directory: string, version: string) => {
  await mkdir(directory, { recursive: true });
  const artifact = async (kind: "dmg" | "app" | "nsis" | "deb", file: string) => {
    const bytes = Buffer.from(`${kind} ${version}`);
    await writeFile(path.join(directory, file), bytes);
    return { kind, file, url: packageUrl(version, file), length: bytes.byteLength, sha256: sha256(bytes) };
  };
  const manifest: Manifest = {
    version,
    commit,
    builds: [
      { target: "darwin-aarch64", artifacts: [await artifact("dmg", `OwnMCP_${version}_aarch64.dmg`), await artifact("app", "OwnMCP.app.tar.gz")] },
      { target: "windows-x86_64", artifacts: [await artifact("nsis", `OwnMCP_${version}_x64-setup.exe`)] },
      { target: "linux-x86_64", artifacts: [await artifact("deb", `ownmcp_${version}_amd64.deb`)] },
    ],
  };
  const text = JSON.stringify(manifest);
  await writeFile(path.join(directory, manifestName), text);
  return { manifest, expected: sha256(text) };
};

export const namesIn = async (tree: string) =>
  (await readdir(tree, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(tree, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, "/"))
    .toSorted();
