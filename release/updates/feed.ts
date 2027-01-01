import { createPrivateKey } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { minisignProblem, type PublicKey, publicKeyOf } from "../minisign.ts";
import { reviewedRoots, unreviewedRoot } from "../registry/root.ts";
import { bodyOf, checkOrder, type Document, documentOf, fileReader, freshnessDays, isSignedBy, type Metadata, metadataLimit, notFound, type Reader, type Root, rootText, Unreachable, versionAt, versionIn, webReader } from "../registry/site.ts";
import { descriptor, type Json, sha256, type Signer, signed, signerOf } from "../tuf/metadata.ts";
import { type Kind, updaterKinds } from "../targets.ts";
import { address, manifestName, packageUrl } from "./addresses.ts";

export const channel = "stable";
export const stableName = `${channel}.json`;
const updaterName = "updater/minisign.pub";

type List = Document & { readonly delegated: { readonly keyids: readonly string[]; readonly keys: Metadata["signed"]["keys"] }; readonly updater: string };
export type Trust = { readonly roots: readonly Root[]; readonly lists: readonly List[]; readonly key: PublicKey; readonly updater: string };

type Delegations = { readonly keys: Metadata["signed"]["keys"]; readonly roles: readonly { readonly name: string; readonly keyids: readonly string[] }[] };
type Custom = { readonly custom?: { readonly keyId?: string } };

const listOf = (text: string): List => {
  const document = documentOf(text);
  const { delegations } = document.signed as Document["signed"] & { readonly delegations?: Delegations };
  const role = delegations?.roles.find(({ name }) => name === "releases");
  const updater = document.signed.targets?.[updaterName]?.hashes.sha256;
  if (delegations === undefined || role === undefined || updater === undefined) throw new Error(`The list ${document.signed.version} names no key for releases or no ${updaterName}.`);
  return { ...document, delegated: { keyids: role.keyids, keys: delegations.keys }, updater };
};

export const trustIn = async (directory: string): Promise<Trust> => {
  const roots = await reviewedRoots(path.join(directory, "roots"), path.join(directory, "root.json"));
  const lists = await Promise.all(roots.map(async ({ signed: { version } }) => listOf(await readFile(path.join(directory, "roots", `${version}.targets.json`), "utf8"))));
  for (const [index, { signed: { version, keys, roles } }] of roots.entries()) {
    const list = lists[index];
    if (list?.signed.version !== version || !isSignedBy(list, roles?.targets?.keyids ?? [], keys)) throw new Error(`${version}.targets.json is not the list that the root ${version} signed.`);
  }
  const [updater, list] = [await readFile(path.join(directory, "minisign.pub"), "utf8"), lists.at(-1)];
  const key = publicKeyOf(updater.split("\n")[1] ?? "");
  const named = list?.signed.targets?.[updaterName] as Custom | undefined;
  if (key === undefined || list?.updater !== sha256(updater) || named?.custom?.keyId !== key.keyId) throw new Error("minisign.pub is not the key that the newest list names.");
  return { roots, lists, key, updater };
};

type Platform = { readonly url: string; readonly signature: string };
type Stable = { readonly version: string; readonly pub_date: string; readonly platforms: Readonly<Record<string, Platform>> };
export type Feed = { readonly root: Root; readonly list: List; readonly timestamp: Document; readonly snapshot: Document; readonly releases: Document; readonly version: string };

const releaseName = /^releases\/stable\/([a-z0-9]+)\/([a-z0-9_]+)\/([a-z]+)\/([0-9.]+)\/([A-Za-z0-9._+-]+)$/u;

const offered = (stable: Stable, { signed: { targets = {} } }: Document, keyId: string) => {
  const files = Object.entries(targets).map(([name, target]) => {
    const [, system = "", arch = "", kind = "", version = "", file = ""] = releaseName.exec(name) ?? [];
    return { platform: `${system}-${arch}-${kind}`, version, file, isBound: (target as Custom | undefined)?.custom?.keyId === keyId };
  });
  const named = files.every(({ platform, version, file, isBound }) => isBound && version === stable.version && stable.platforms[platform]?.url === packageUrl(version, file));
  if (files.length === 0 || !named || Object.keys(stable.platforms).length !== files.length) throw new Error(`${stableName} and the signed releases name different packages.`);
  return stable.version;
};

export const feedOf = async (read: Reader, { roots, lists }: Trust): Promise<Feed | undefined> => {
  const text = async (name: string) => {
    const bytes = await read(name, metadataLimit);
    return bytes === undefined ? undefined : Buffer.from(bytes).toString("utf8");
  };
  const present = async (name: string) => {
    const found = await text(name);
    if (found === undefined) throw new Error(`${name} is absent.`);
    return found;
  };
  const first = await text("metadata/timestamp.json");
  if (first === undefined) return undefined;
  const timestamp = documentOf(first);
  const snapshot = documentOf(await present(`metadata/${versionIn(timestamp, "snapshot.json")}.snapshot.json`));
  const list = listOf(await present(`metadata/${versionIn(snapshot, "targets.json")}.targets.json`));
  const releases = documentOf(await present(`metadata/${versionIn(snapshot, "releases.json")}.releases.json`));
  const held = await Promise.all(roots.slice(1).map(async (root, index) => bodyOf((await rootText(read, index + 2)) ?? "") === bodyOf(root.text)));
  const root = roots.at(held.indexOf(false));
  if (root === undefined) throw new Error("No root is reviewed.");
  const { keys, roles } = root.signed;
  const isWhole =
    timestamp.signed.meta?.["snapshot.json"]?.hashes?.sha256 === sha256(snapshot.text) &&
    versionIn(timestamp, "snapshot.json") === snapshot.signed.version &&
    versionIn(snapshot, "releases.json") === releases.signed.version &&
    isSignedBy(timestamp, roles?.timestamp?.keyids ?? [], keys) &&
    isSignedBy(snapshot, roles?.snapshot?.keyids ?? [], keys) &&
    lists[root.signed.version - 1]?.text === list.text &&
    isSignedBy(releases, list.delegated.keyids, list.delegated.keys);
  if (!isWhole) throw new Error("No reviewed root that it serves names the keys that signed it.");
  const updater = await present(`targets/${list.updater}.${updaterName}`);
  if (sha256(updater) !== list.updater) throw new Error(`${updaterName} is not the signed one.`);
  const { keyId } = publicKeyOf(updater.split("\n")[1] ?? "") ?? {};
  return { root, list, timestamp, snapshot, releases, version: offered(JSON.parse(await present(stableName)) as Stable, releases, keyId ?? "") };
};

export const treeReader = (tree: string) => fileReader(tree, "");
export const publicReader = (from: string) => webReader(from, "follow");

const isKnown = (name: string, text: string, { roots, lists }: Trust) => {
  if (name === stableName || name === "metadata/timestamp.json") return true;
  if (name === notFound.name) return text === notFound.text;
  const [, version, role] = /^metadata\/([1-9]\d*)\.(root|targets|snapshot|releases)\.json$/u.exec(name) ?? [];
  const index = Number(version) - 1;
  if (role === "root") return roots[index]?.text === text;
  if (role === "targets") return lists[index]?.text === text;
  if (role === undefined) return lists.some(({ updater }) => name === `targets/${updater}.${updaterName}` && sha256(text) === updater);
  const document = documentOf(text);
  if (document.signed.version !== Number(version)) return false;
  return role === "snapshot" ? roots.some(({ signed: { keys, roles } }) => isSignedBy(document, roles?.snapshot?.keyids ?? [], keys)) : lists.some(({ delegated: { keyids, keys } }) => isSignedBy(document, keyids, keys));
};

const filesIn = async (tree: string) => {
  const entries = await readdir(tree, { recursive: true, withFileTypes: true });
  return Promise.all(
    entries
      .map((entry) => ({ entry, name: path.relative(tree, path.join(entry.parentPath, entry.name)).replaceAll(path.sep, "/") }))
      .filter(({ entry, name }) => !entry.isDirectory() && name !== ".git" && !name.startsWith(".git/"))
      .map(async ({ entry, name }) => ({ name, text: entry.isFile() ? await readFile(path.join(tree, name), "utf8") : undefined })),
  );
};

const wholeFeed = async (tree: string, trust: Trust) => {
  const feed = await feedOf(treeReader(tree), trust);
  if (feed === undefined) throw new Error(`${tree} holds no feed.`);
  const foreign = (await filesIn(tree)).filter(({ name, text }) => text === undefined || !isKnown(name, text, trust)).map(({ name }) => name);
  if (foreign.length > 0) throw new Error(`${tree} holds files that no release signed: ${foreign.join(", ")}.`);
  return feed;
};

const numbers = ({ root, timestamp, snapshot, releases }: Feed) => [root, timestamp, snapshot, releases].map(({ signed: { version } }) => version);
export const numberOf = (feed: Feed | undefined) => String(feed?.releases.signed.version ?? "none");
const isOlder = (feed: Feed, other: Feed) => numbers(other).some((version, index) => version > (numbers(feed)[index] ?? 0));

const refuseForeignRoot = async (read: Reader, trust: Trust, place: string) => {
  const version = await unreviewedRoot(read, trust.roots);
  if (version !== undefined) throw new Error(`${place} holds a valid root ${version} that main does not hold. Put its file back into release/tuf/roots, since an app keeps the root.`);
};

export type Manifest = {
  readonly version: string;
  readonly commit: string;
  readonly builds: readonly { readonly target: string; readonly artifacts: readonly { readonly kind: Kind; readonly file: string; readonly url: string; readonly length: number; readonly sha256: string }[] }[];
};

export const manifestIn = async (files: string, expected: string): Promise<Manifest> => {
  const text = await readFile(path.join(files, manifestName));
  if (sha256(text) !== expected) throw new Error(`${manifestName} has the SHA-256 ${sha256(text)}, and admit accepted ${expected}.`);
  return JSON.parse(text.toString("utf8")) as Manifest;
};

export const packagesIn = async (files: string, manifest: Manifest) =>
  Promise.all(
    manifest.builds.flatMap(({ target, artifacts }) =>
      artifacts.map(async (artifact) => {
        const bytes = await readFile(path.join(files, artifact.file));
        if (sha256(bytes) !== artifact.sha256 || bytes.byteLength !== artifact.length) throw new Error(`${artifact.file} is not the file that the manifest names.`);
        const [system = "", arch = ""] = target.split("-");
        return { ...artifact, target, system, arch, bytes };
      }),
    ),
  );

export type Keys = { readonly releases: Signer; readonly snapshot: Signer; readonly timestamp: Signer };
export type SignPackage = (file: string, version: string) => Promise<string>;
export type Signing = { readonly served: string; readonly admitted: string; readonly files: string; readonly expected: string; readonly out: string; readonly trust: Trust; readonly keys: Keys; readonly signPackage: SignPackage; readonly now: number };

const authorized = (name: string, { keyid }: Signer, keyids: readonly string[] = []) => {
  if (keyids.length !== 1 || keyids[0] !== keyid) throw new Error(`The newest root and its list name another key for ${name}.`);
};

export const timestampOf = (snapshot: string, version: number, signer: Signer, now: number) => {
  const meta: Json = { "snapshot.json": { version: documentOf(snapshot).signed.version, length: Buffer.byteLength(snapshot), hashes: { sha256: sha256(snapshot) } } };
  const expires = `${new Date(now + freshnessDays * 86_400_000).toISOString().slice(0, 19)}Z`;
  return signed({ _type: "timestamp", spec_version: "1.0.0", version, expires, meta }, [signer]);
};

export const sign = async ({ served, admitted, files, expected, out, trust, keys, signPackage, now }: Signing) => {
  const [root, list] = [trust.roots.at(-1), trust.lists.at(-1)];
  if (root === undefined || list === undefined) throw new Error("No root is reviewed.");
  const { expires, roles } = root.signed;
  if (Date.parse(expires) <= now) throw new Error(`The root ${root.signed.version} expired on ${expires}.`);
  authorized("releases", keys.releases, list.delegated.keyids);
  authorized("the snapshot", keys.snapshot, roles?.snapshot?.keyids);
  authorized("the timestamp", keys.timestamp, roles?.timestamp?.keyids);
  const manifest = await manifestIn(files, expected);
  const packages = (await packagesIn(files, manifest)).filter(({ kind }) => updaterKinds.has(kind));
  const before = await feedOf(treeReader(served), trust).catch(() => undefined);
  if (numberOf(before) !== admitted) throw new Error(`The branch served has the releases ${numberOf(before)}, and admit read the releases ${admitted}. Rerun all jobs, so that admit reads the feed again.`);
  const version = versionAt(now);
  if (before !== undefined) checkOrder({ ...before, targets: before.releases }, version);
  const { keyId } = trust.key;
  const entries = [];
  for (const { system, arch, kind, file, url, bytes } of packages) {
    const signature = (await signPackage(path.join(files, file), manifest.version)).trim();
    const problem = minisignProblem(signature, bytes, trust.key);
    if (problem !== undefined) throw new Error(`The new signature of ${file} ${problem}.`);
    const custom = { channel, system, arch, kind, version: manifest.version, keyId };
    const name = `releases/${channel}/${system}/${arch}/${kind}/${manifest.version}/${file}`;
    entries.push({ name, target: descriptor({ name, bytes, custom }), platform: `${system}-${arch}-${kind}`, url, signature });
  }
  const common = { spec_version: "1.0.0", expires, version };
  const releases = signed({ _type: "targets", ...common, targets: Object.fromEntries(entries.map(({ name, target }) => [name, target])) }, [keys.releases]);
  const snapshot = signed({ _type: "snapshot", ...common, meta: { "targets.json": { version: list.signed.version }, "releases.json": { version } } }, [keys.snapshot]);
  const stable: Stable = { version: manifest.version, pub_date: `${new Date(now).toISOString().slice(0, 19)}Z`, platforms: Object.fromEntries(entries.map(({ platform, url, signature }) => [platform, { signature, url }])) };
  const kept = before === undefined ? [] : [before.snapshot, before.releases].map(({ text, signed: { version: number } }, index) => [`metadata/${number}.${index === 0 ? "snapshot" : "releases"}.json`, text] as const);
  const updaters = before === undefined ? [] : [[`targets/${before.list.updater}.${updaterName}`, await readFile(path.join(served, "targets", `${before.list.updater}.${updaterName}`), "utf8")] as const];
  const tree = new Map([
    ...kept,
    ...updaters,
    ...trust.roots.map(({ name, text }) => [`metadata/${name}`, text] as const),
    ...trust.lists.map(({ text, signed: { version: number } }) => [`metadata/${number}.targets.json`, text] as const),
    [`targets/${list.updater}.${updaterName}`, trust.updater],
    [`metadata/${version}.releases.json`, releases],
    [`metadata/${version}.snapshot.json`, snapshot],
    ["metadata/timestamp.json", timestampOf(snapshot, version, keys.timestamp, now)],
    [stableName, `${JSON.stringify(stable, null, 2)}\n`],
    [notFound.name, notFound.text],
  ]);
  for (const [name, text] of tree) {
    await mkdir(path.dirname(path.join(out, name)), { recursive: true });
    await writeFile(path.join(out, name), text);
  }
  await wholeFeed(out, trust);
};

const isSame = async (left: string, right: string) => {
  const [one, other] = await Promise.all([left, right].map(async (tree) => JSON.stringify((await filesIn(tree)).toSorted((a, b) => (a.name < b.name ? -1 : 1)))));
  return one === other;
};

export const follow = async (served: string, next: string, trust: Trust): Promise<"news" | "served"> => {
  const feed = await wholeFeed(next, trust);
  await refuseForeignRoot(treeReader(served), trust, "The branch served");
  if (await isSame(served, next)) return "served";
  const before = await feedOf(treeReader(served), trust).catch(() => undefined);
  if (before !== undefined && (isOlder(feed, before) || feed.timestamp.signed.version === before.timestamp.signed.version)) {
    throw new Error(`The branch served offers ${before.version} in a newer feed than this run signed. Only if ${feed.version} shall replace it, start publish.yml with offer: ${feed.version}.`);
  }
  for (const name of await readdir(served)) if (name !== ".git") await rm(path.join(served, name), { recursive: true, force: true });
  for (const { name, text = "" } of await filesIn(next)) {
    await mkdir(path.dirname(path.join(served, name)), { recursive: true });
    await writeFile(path.join(served, name), text);
  }
  return "news";
};

export const feedsFor = async (served: string, from: string, trust: Trust) => {
  const feed = await wholeFeed(served, trust);
  const read = publicReader(from);
  await refuseForeignRoot(read, trust, "The public address");
  const open = await feedOf(read, trust).catch((error: unknown) => {
    if (error instanceof Unreachable) throw error;
    return undefined;
  });
  if (open !== undefined && isOlder(feed, open)) throw new Error("The branch served holds an older feed than the public address.");
  return { feed, open };
};

export const checkDeploy = async (served: string, from: string, trust: Trust) => (await feedsFor(served, from, trust)).feed.version;

const secret = (name: string) => {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is empty.`);
  return value;
};

export const tauriSigner =
  (binary: string, key: string): SignPackage =>
  async (file, version) => {
    const { exitCode } = Bun.spawnSync([binary, "signer", "sign", "-p", "", "--app-version", version, file], { env: { PATH: process.env.PATH, TAURI_SIGNING_PRIVATE_KEY: key }, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    if (exitCode !== 0) throw new Error(`Tauri's signer ended with ${exitCode} for ${path.basename(file)}.`);
    const signature = await readFile(`${file}.sig`, "utf8");
    await rm(`${file}.sig`);
    return signature;
  };

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const [served, second, third, fourth, fifth, sixth] = rest;
  const trust = () => trustIn(path.join(import.meta.dir, "..", "tuf"));
  if (command === "sign" && served !== undefined && second !== undefined && third !== undefined && fourth !== undefined && fifth !== undefined && sixth !== undefined && rest.length === 6) {
    const key = (name: string) => signerOf(createPrivateKey(secret(name)));
    const keys = { releases: key("UPDATES_RELEASES_KEY"), snapshot: key("UPDATES_SNAPSHOT_KEY"), timestamp: key("UPDATES_TIMESTAMP_KEY") };
    await sign({ served, admitted: second, files: third, expected: fourth, signPackage: tauriSigner(path.resolve(fifth), secret("UPDATES_MINISIGN_KEY")), out: sixth, trust: await trust(), keys, now: Date.now() });
  } else if (command === "follow" && served !== undefined && second !== undefined && rest.length === 2) {
    console.log(`feed=${await follow(served, second, await trust())}`);
  } else if (command === "check" && served !== undefined && rest.length === 1) {
    console.log(`The branch served offers ${await checkDeploy(served, address, await trust())}.`);
  } else {
    console.error("Usage: bun release/updates/feed.ts sign <served tree> <number of its releases, or none> <files> <SHA-256 of the manifest> <Tauri's signer> <new tree>\n       bun release/updates/feed.ts follow <served tree> <new tree>\n       bun release/updates/feed.ts check <served tree>");
    process.exitCode = 2;
  }
}
