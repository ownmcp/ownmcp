import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { redirects } from "./addresses.ts";
import { sha256 } from "../tuf/metadata.ts";
import { feedOf, numberOf, sign, treeReader, trustIn } from "./feed.ts";
import { keysOf, packageSigner, ringOf, writeFiles, writeTrust } from "./feed.fixture.ts";
import { type Reader, readAsDevices, redirectOf } from "./read.ts";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

const digest = "a".repeat(64);

test.each([
  ["as written", redirects],
  ["in the opposite order", redirects.toReversed()],
])("the website leads packages to the GitHub release and every other file to GitHub Pages, with the rules %s", (_, rules) => {
  const pages = "https://ownmcp.github.io/ownmcp";
  expect(
    ["stable.json", "metadata/timestamp.json", `targets/${digest}.updater/minisign.pub`, `targets/${digest}.releases/stable/windows/x86_64/nsis/0.1.1/OwnMCP_0.1.1_x64-setup.exe`].map((name) => redirectOf(`/updates/${name}`, rules)),
  ).toEqual([`${pages}/stable.json`, `${pages}/metadata/timestamp.json`, `${pages}/targets/${digest}.updater/minisign.pub`, "https://github.com/ownmcp/ownmcp/releases/download/v0.1.1/OwnMCP_0.1.1_x64-setup.exe"]);
  expect(["/index.html", "/updates/", "/updates/other", `/updates/targets/${digest}`, `/updates/targets/${digest}.releases/stable/windows`].map((name) => redirectOf(name, rules))).toEqual(Array(5).fill(undefined));
  expect(rules.filter(({ from }) => !from.startsWith("/updates/"))).toEqual([]);
});

const release = async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-read-"));
  folders.push(folder);
  const ring = ringOf();
  const [tuf, empty] = [path.join(folder, "tuf"), path.join(folder, "empty")];
  await mkdir(empty);
  await writeTrust(tuf, [ring]);
  const trust = await trustIn(tuf);
  const feed = async (version: string, served: string, at: number) => {
    const [files, out] = [path.join(folder, `files-${version}`), path.join(folder, `feed-${version}`)];
    const { manifest, expected } = await writeFiles(files, version);
    await sign({ served, admitted: numberOf(await feedOf(treeReader(served), trust)), files, expected, out, trust, keys: keysOf(ring), signPackage: packageSigner(ring), now: at });
    return { files, tree: out, manifest };
  };
  return { trust, empty, feed };
};

const asked: string[][] = [];
const reader =
  (trust: Awaited<ReturnType<typeof trustIn>>): Reader =>
  async (store, from, ...request) => {
    asked.push([path.basename(store), ...request.slice(0, 1), ...request.slice(3, 4)]);
    const read = async (name: string) => {
      const answer = await fetch(new URL(name, from));
      return answer.ok ? new Uint8Array(await answer.arrayBuffer()) : undefined;
    };
    const feed = await feedOf(read, trust);
    if (request.length === 0) return feed?.version ?? "";
    const [system, arch, kind, version, file] = request;
    const name = `releases/stable/${system}/${arch}/${kind}/${version}/${file}`;
    const hash = feed?.releases.signed.targets?.[name]?.hashes.sha256 ?? "";
    const bytes = await read(`targets/${hash}.${name}`);
    return `${sha256(bytes ?? "")} ${bytes?.byteLength}`;
  };

test("a new device and one that knows the feed before read the package of each system through the redirects", async () => {
  const { trust, empty, feed } = await release();
  const now = Date.now();
  const first = await feed("0.1.0", empty, now - 60_000);
  const second = await feed("0.1.1", first.tree, now);
  asked.splice(0);
  expect(await readAsDevices({ reading: { read: reader(trust), trust, files: second.files, manifest: second.manifest }, tree: second.tree, previous: first.tree })).toBe("0.1.0");
  const packages = (store: string) => ["darwin", "windows", "linux"].map((system) => [store, system, "0.1.1"]);
  expect(asked).toEqual([["known"], ...packages("new-1"), ...packages("known")]);
});

test("the reading stops for a feed of another version, a changed package and a changed signature", async () => {
  const { trust, empty, feed } = await release();
  const { files, tree, manifest } = await feed("0.1.0", empty, Date.now());
  const refusal = (changed: { readonly read?: Reader; readonly manifest?: typeof manifest } = {}) =>
    readAsDevices({ reading: { read: reader(trust), trust, files, manifest, ...changed }, tree, previous: empty }).then(
      () => "",
      (error: Error) => error.message,
    );
  expect(await refusal({ manifest: { ...manifest, version: "0.1.9" } })).toContain("offers 0.1.0, and this run offers 0.1.9.");
  expect(await refusal({ read: () => Promise.resolve(`${"0".repeat(64)} 1`) })).toContain("The reader of the app got 000");
  const file = path.join(tree, "stable.json");
  const stable = JSON.parse(await readFile(file, "utf8")) as { readonly platforms: Record<string, { signature: string }> };
  const [app, deb] = [stable.platforms["darwin-aarch64-app"], stable.platforms["linux-x86_64-deb"]];
  if (app === undefined || deb === undefined) throw new Error("The feed lacks a package.");
  app.signature = deb.signature;
  await writeFile(file, JSON.stringify(stable));
  expect(await refusal()).toBe("The signature of OwnMCP.app.tar.gz in stable.json does not verify the staged bytes.");
});
