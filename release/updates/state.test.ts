import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Get } from "../../scripts/github.ts";
import { sha256 } from "../tuf/metadata.ts";
import { downloads } from "./addresses.ts";
import { feedOf, sign, trustIn } from "./feed.ts";
import { expires, keysOf, packageSigner, ringOf, writeFiles, writeTrust } from "./feed.fixture.ts";
import { type Reader, serve } from "./read.ts";
import { checkDates, isReleased, readPublic } from "./state.ts";

const now = Date.parse("2027-01-10T00:00:00Z");
const day = 86_400_000;
const folders: string[] = [];
const servers: ReturnType<typeof serve>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop(true)));
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

const refusalOf = (work: Promise<unknown>) => work.then(() => "", (error: Error) => error.message);

const online = async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-state-"));
  folders.push(folder);
  const ring = ringOf();
  const [tuf, empty, files, tree] = [path.join(folder, "tuf"), path.join(folder, "empty"), path.join(folder, "files"), path.join(folder, "tree")];
  await mkdir(empty);
  await writeTrust(tuf, [ring]);
  const trust = await trustIn(tuf);
  const { expected } = await writeFiles(files, "0.1.0");
  await sign({ served: empty, admitted: "none", files, expected, out: tree, trust, keys: keysOf(ring), signPackage: packageSigner(ring), now });
  const site = serve({ tree, files, version: "0.1.0" });
  servers.push(site);
  const from = new URL("/updates/", site.url).href;
  const download = async (url: string) => new Uint8Array(await readFile(path.join(files, url.slice(`${downloads}v0.1.0/`.length))));
  const read: Reader = async (_store, address, system, arch, kind, version, file) => {
    const get = async (name: string) => {
      const answer = await fetch(new URL(name, address));
      return answer.ok ? new Uint8Array(await answer.arrayBuffer()) : undefined;
    };
    const name = `releases/stable/${system}/${arch}/${kind}/${version}/${file}`;
    const target = (await feedOf(get, trust))?.releases.signed.targets?.[name];
    const bytes = await get(`targets/${target?.hashes.sha256}.${name}`);
    if (bytes === undefined || sha256(bytes) !== target?.hashes.sha256) throw new Error(`The reader of the app refuses ${file}.`);
    return `${sha256(bytes)} ${bytes.byteLength}`;
  };
  return { folder, ring, tuf, trust, files, tree, from, read, download };
};

test("the check reads the package of each system from the public address", async () => {
  expect(await readPublic(await online())).toEqual({ version: "0.1.0", platforms: ["darwin-aarch64-app", "windows-x86_64-nsis", "linux-x86_64-deb"] });
});

test("the check is red for an absent feed, an absent package and a changed one", async () => {
  const one = await online();
  await writeFile(path.join(one.files, "OwnMCP.app.tar.gz"), "app 0.1.9");
  expect(await refusalOf(readPublic(one))).toBe("The reader of the app refuses OwnMCP.app.tar.gz.");
  await rm(path.join(one.files, "OwnMCP.app.tar.gz"));
  expect(await refusalOf(readPublic(one))).toBe("The reader of the app refuses OwnMCP.app.tar.gz.");
  await rm(path.join(one.tree, "metadata", "timestamp.json"));
  expect(await refusalOf(readPublic(one))).toBe(`${one.from} holds no feed.`);
});

test("the check is red when the updater downloads another package than the reader of the app", async () => {
  const one = await online();
  const other = new TextEncoder().encode("another package");
  expect(await refusalOf(readPublic({ ...one, download: () => Promise.resolve(other) }))).toContain(`OwnMCP.app.tar.gz, and ${downloads}v0.1.0/OwnMCP.app.tar.gz holds ${sha256(other)} ${other.byteLength}.`);
});

test("the check is red when the updater would refuse the signature in stable.json", async () => {
  const one = await online();
  const file = path.join(one.tree, "stable.json");
  const stable = JSON.parse(await readFile(file, "utf8")) as { readonly platforms: Record<string, { signature: string }> };
  const [app, deb] = [stable.platforms["darwin-aarch64-app"], stable.platforms["linux-x86_64-deb"]];
  if (app === undefined || deb === undefined) throw new Error("The feed lacks a package.");
  app.signature = deb.signature;
  await writeFile(file, JSON.stringify(stable));
  expect(await refusalOf(readPublic(one))).toBe("The signature of OwnMCP.app.tar.gz in stable.json does not verify the staged bytes.");
});

test("the check is red for a root that main does not hold, since the apps follow it", async () => {
  const one = await online();
  const ahead = path.join(one.folder, "ahead");
  await writeTrust(ahead, [one.ring, ringOf()]);
  await writeFile(path.join(one.tree, "metadata", "2.root.json"), await readFile(path.join(ahead, "roots", "2.root.json")));
  expect(await refusalOf(readPublic(one))).toContain("holds a valid root 2 that main does not hold");
});

test("a missed refresh turns the check red after three days, and the end of the root 120 days ahead", async () => {
  const { from, trust } = await online();
  const end = Date.parse(expires);
  const found = async (at: number) => (await checkDates(from, trust, at)).map((problem) => problem.split(" ").slice(0, 2).join(" "));
  expect(await found(now + 3 * day)).toEqual([]);
  expect(await found(now + 3 * day + 60_000)).toEqual(["timestamp.json is"]);
  const files = ["The root", "The list", "The snapshot", "The releases"];
  expect([await found(end - 120 * day), await found(end - 120 * day + 60_000)]).toEqual([["timestamp.json is"], ["timestamp.json is", ...files]]);
});

test("a feed is due once a version is published, and a draft or another tag is none", async () => {
  const given =
    (...releases: readonly unknown[]): Get =>
    () =>
      Promise.resolve({ body: releases, next: undefined });
  const release = { id: 1, tag_name: "v0.1.0", draft: false, body: "" };
  expect([await isReleased(given()), await isReleased(given({ ...release, draft: true }, { ...release, tag_name: "bridge-1" })), await isReleased(given(release))]).toEqual([false, false, true]);
});
