import { afterEach, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sha256, signed } from "../tuf/metadata.ts";
import { checkDeploy, feedOf, follow, numberOf, sign, timestampOf, treeReader, trustIn } from "./feed.ts";
import { expires, keysOf, namesIn, packageSigner, type Ring, ringOf, writeFiles, writeTrust } from "./feed.fixture.ts";

const now = Date.parse("2027-01-10T00:00:00Z");
const seconds = now / 1000;
const minute = 60_000;
const folders: string[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop(true)));
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

const refusalOf = (work: Promise<unknown>) => work.then(() => "", (error: Error) => error.message);

const line = async (rings: readonly Ring[] = [ringOf()]) => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-updates-"));
  folders.push(folder);
  const [tuf, served] = [path.join(folder, "tuf"), path.join(folder, "served")];
  await mkdir(served, { recursive: true });
  await writeTrust(tuf, rings);
  let count = 0;
  const make = async (version: string, { at = now, keys = rings.at(-1) as Ring, packages = keys, from = served, admitted }: { readonly at?: number; readonly keys?: Ring; readonly packages?: Ring; readonly from?: string; readonly admitted?: string } = {}) => {
    count += 1;
    const [files, out] = [path.join(folder, `files-${count}`), path.join(folder, `feed-${count}`)];
    const { expected } = await writeFiles(files, version);
    const trust = await trustIn(tuf);
    const number = admitted ?? numberOf(await feedOf(treeReader(from), trust).catch(() => undefined));
    await sign({ served: from, admitted: number, files, expected, out, trust, keys: keysOf(keys), signPackage: packageSigner(packages), now: at });
    return out;
  };
  const offer = async (version: string, at = now) => {
    const out = await make(version, { at });
    await follow(served, out, await trustIn(tuf));
    return out;
  };
  const offered = async (tree = served) => (await feedOf(treeReader(tree), await trustIn(tuf)))?.version;
  return { folder, tuf, served, make, offer, offered };
};

const hosted = (tree: string) => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async ({ url }) => ((file) => file.exists().then((exists) => (exists ? new Response(file) : new Response("", { status: 404 }))))(Bun.file(path.join(tree, new URL(url).pathname))) });
  servers.push(server);
  return server.url.href;
};

describe("a feed", () => {
  test("offers the update package of each system, and its metadata ends with the root or after 14 days", async () => {
    const ring = ringOf();
    const { served, offer, tuf } = await line([ring]);
    await offer("0.1.0");
    const stable = JSON.parse(await readFile(path.join(served, "stable.json"), "utf8")) as { version: string; platforms: Record<string, { url: string }> };
    const feed = await feedOf(treeReader(served), await trustIn(tuf));
    const updater = sha256(await readFile(path.join(tuf, "minisign.pub")));
    expect({ files: await namesIn(served), version: stable.version, urls: Object.fromEntries(Object.entries(stable.platforms).map(([name, { url }]) => [name, url])), ends: [feed?.releases, feed?.snapshot, feed?.timestamp].map((document) => document?.signed.expires) }).toEqual({
      files: ["404.html", "metadata/1.root.json", "metadata/1.targets.json", `metadata/${seconds}.releases.json`, `metadata/${seconds}.snapshot.json`, "metadata/timestamp.json", "stable.json", `targets/${updater}.updater/minisign.pub`],
      version: "0.1.0",
      urls: {
        "darwin-aarch64-app": "https://github.com/ownmcp/ownmcp/releases/download/v0.1.0/OwnMCP.app.tar.gz",
        "windows-x86_64-nsis": "https://github.com/ownmcp/ownmcp/releases/download/v0.1.0/OwnMCP_0.1.0_x64-setup.exe",
        "linux-x86_64-deb": "https://github.com/ownmcp/ownmcp/releases/download/v0.1.0/ownmcp_0.1.0_amd64.deb",
      },
      ends: [expires, expires, "2027-01-24T00:00:00Z"],
    });
  });

  test("keeps the signed files of the feed before it and drops the older ones", async () => {
    const { served, offer } = await line();
    for (const [index, version] of ["0.1.0", "0.1.1", "0.1.2"].entries()) await offer(version, now + index * minute);
    expect((await namesIn(served)).filter((name) => name.endsWith(".releases.json"))).toEqual([60, 120].map((after) => `metadata/${seconds + after}.releases.json`));
  });

  test("can offer the version before again, with higher numbers", async () => {
    const { offer, offered, served, tuf } = await line();
    await offer("0.1.0");
    await offer("0.1.1", now + minute);
    await offer("0.1.0", now + 2 * minute);
    expect([await offered(), (await feedOf(treeReader(served), await trustIn(tuf)))?.releases.signed.version]).toEqual(["0.1.0", seconds + 120]);
  });

  test("takes new online keys and a new root, and a tree of the old keys no longer replaces it", async () => {
    const first = ringOf();
    const online = ringOf(first);
    const { served, folder, tuf, offer, offered, make } = await line([first]);
    await offer("0.1.0");
    const old = path.join(folder, "old");
    await cp(served, old, { recursive: true });
    const known = (await namesIn(served)).filter((name) => name.startsWith("targets/"));
    await writeTrust(tuf, [first, online, ringOf()]);
    expect(await offered()).toBe("0.1.0");
    expect(await refusalOf(make("0.1.0", { at: now + minute, keys: first }))).toBe("The newest root and its list name another key for releases.");
    const last = ringOf();
    await writeTrust(tuf, [first, online, last]);
    await follow(served, await make("0.1.0", { at: now + minute, keys: last }), await trustIn(tuf));
    expect((await feedOf(treeReader(served), await trustIn(tuf)))?.root.signed.version).toBe(3);
    expect(await namesIn(served)).toEqual(expect.arrayContaining(known));
    expect(await refusalOf(follow(served, old, await trustIn(tuf)))).toContain("in a newer feed than this run signed");
  });
});

test("a feed whose releases have the signature of a foreign key offers nothing", async () => {
  const { served, offer, offered } = await line();
  await offer("0.1.0");
  const file = path.join(served, `metadata/${seconds}.releases.json`);
  const { signed: content } = JSON.parse(await readFile(file, "utf8")) as { readonly signed: Parameters<typeof signed>[0] };
  await writeFile(file, signed(content, [keysOf(ringOf()).releases]));
  expect(await refusalOf(offered())).toBe("No reviewed root that it serves names the keys that signed it.");
});

describe("the signing refuses", () => {
  test.each(["releases", "snapshot", "timestamp"] as const)("a foreign key for %s", async (role) => {
    const ring = ringOf();
    const { make } = await line([ring]);
    expect(await refusalOf(make("0.1.0", { keys: { ...ring, [role]: ringOf()[role] }, packages: ring }))).toContain("name another key for");
  });

  test("a foreign key of the updater", async () => {
    const { make } = await line();
    expect(await refusalOf(make("0.1.0", { packages: ringOf() }))).toContain("The new signature of OwnMCP.app.tar.gz names the key");
  });

  test("a changed package and another manifest than the accepted one", async () => {
    const ring = ringOf();
    const { folder, served, tuf } = await line([ring]);
    const files = path.join(folder, "files");
    const { expected } = await writeFiles(files, "0.1.0");
    const attempt = async (digest: string) => refusalOf(sign({ served, admitted: "none", files, expected: digest, out: path.join(folder, "out"), trust: await trustIn(tuf), keys: keysOf(ring), signPackage: packageSigner(ring), now }));
    expect(await attempt("0".repeat(64))).toContain("and admit accepted 000");
    await writeFile(path.join(files, "OwnMCP.app.tar.gz"), "app 0.1.9");
    expect(await attempt(expected)).toBe("OwnMCP.app.tar.gz is not the file that the manifest names.");
  });

  test("an expired root", async () => {
    const { make } = await line();
    expect(await refusalOf(make("0.1.0", { at: Date.parse(expires) }))).toBe(`The root 1 expired on ${expires}.`);
  });

  test("a feed that another start changed after admit read it, and passes a feed whose timestamp alone is new", async () => {
    const ring = ringOf();
    const { offer, make, served, tuf } = await line([ring]);
    const admitted = async () => numberOf(await feedOf(treeReader(served), await trustIn(tuf)));
    expect(await admitted()).toBe("none");
    await offer("0.1.0");
    expect(await refusalOf(make("0.1.0", { at: now + minute, admitted: "none" }))).toContain("Rerun all jobs, so that admit reads the feed again.");
    const before = await admitted();
    await offer("0.1.1", now + minute);
    await offer("0.1.0", now + 2 * minute);
    expect(await refusalOf(make("0.1.1", { at: now + 3 * minute, admitted: before }))).toContain("Rerun all jobs, so that admit reads the feed again.");
    const read = await admitted();
    const later = now + 3 * minute;
    const snapshot = await readFile(path.join(served, `metadata/${read}.snapshot.json`), "utf8");
    await writeFile(path.join(served, "metadata", "timestamp.json"), timestampOf(snapshot, later / 1000, keysOf(ring).timestamp, later));
    expect(await refusalOf(make("0.1.1", { at: later + minute, admitted: read }))).toBe("");
  });

  test("a clock that does not stand after the served numbers", async () => {
    const { offer, make } = await line();
    await offer("0.1.0");
    expect(await refusalOf(make("0.1.1", { at: now }))).toContain("is not lower than this second");
  });
});

describe("the branch served", () => {
  test("takes the same feed twice, as after a killed run", async () => {
    const { served, offer, tuf } = await line();
    const feed = await offer("0.1.0");
    expect(await follow(served, feed, await trustIn(tuf))).toBe("served");
  });

  test("refuses a feed that is older than the served one, and names the next step", async () => {
    const { served, offer, offered, make, tuf } = await line();
    await offer("0.1.0");
    const late = await make("0.1.1", { at: now + minute });
    await offer("0.1.0", now + 2 * minute);
    expect(await refusalOf(follow(served, late, await trustIn(tuf)))).toBe("The branch served offers 0.1.0 in a newer feed than this run signed. Only if 0.1.1 shall replace it, start publish.yml with offer: 0.1.1.");
    expect(await offered()).toBe("0.1.0");
  });

  test("refuses another feed of the same second", async () => {
    const { served, folder, offer, offered, make, tuf } = await line();
    const other = await make("0.1.1", { from: path.join(folder, "empty") });
    await offer("0.1.0");
    expect(await refusalOf(follow(served, other, await trustIn(tuf)))).toContain("in a newer feed than this run signed");
    expect(await offered()).toBe("0.1.0");
  });

  test("refuses a snapshot that timestamp.json does not name, even with a valid signature", async () => {
    const ring = ringOf();
    const { served, make, offered, tuf } = await line([ring]);
    const feed = await make("0.1.0");
    const file = path.join(feed, `metadata/${seconds}.snapshot.json`);
    const { signed: content } = JSON.parse(await readFile(file, "utf8")) as { readonly signed: Parameters<typeof signed>[0] };
    await writeFile(file, signed({ ...content, expires: "2028-01-01T00:00:00Z" }, [keysOf(ring).snapshot]));
    expect(await refusalOf(follow(served, feed, await trustIn(tuf)))).not.toBe("");
    expect(await offered()).toBeUndefined();
  });

  test("keeps a root that main does not know, since apps may have followed it", async () => {
    const [first, second] = [ringOf(), ringOf()];
    const { served, folder, make, offer, tuf } = await line([first]);
    await offer("0.1.0");
    const next = await make("0.1.1", { at: now + minute });
    const ahead = path.join(folder, "ahead");
    await writeTrust(ahead, [first, second]);
    await cp(path.join(ahead, "roots", "2.root.json"), path.join(served, "metadata", "2.root.json"));
    expect(await refusalOf(follow(served, next, await trustIn(tuf)))).toContain("The branch served holds a valid root 2 that main does not hold");
  });

  test.each<[string, string, (text: string) => string]>([
    ["a package of another address", "stable.json", (text) => text.replace("releases/download/v0.1.0/OwnMCP.app", "releases/download/v0.0.9/OwnMCP.app")],
    ["another version in stable.json", "stable.json", (text) => text.replace('"version": "0.1.0"', '"version": "0.1.9"')],
    ["a platform in stable.json that no release signed", "stable.json", (text) => text.replace('"platforms": {', '"platforms": { "linux-aarch64-deb": { "url": "https://example.com/ownmcp.deb", "signature": "" },')],
    ["changed releases", `metadata/${seconds}.releases.json`, (text) => text.replace(/"length": \d+/u, '"length": 1')],
    ["a changed page", "404.html", () => "<script></script>"],
    ["a foreign file", "index.html", () => "<script></script>"],
  ])("refuses a feed with %s", async (_, name, change) => {
    const { served, make, tuf, offered } = await line();
    const feed = await make("0.1.0");
    const file = path.join(feed, name);
    await writeFile(file, change(await readFile(file, "utf8").catch(() => "")));
    expect(await refusalOf(follow(served, feed, await trustIn(tuf)))).not.toBe("");
    expect(await offered()).toBeUndefined();
  });
});

describe("a deployment", () => {
  test("passes a feed that is newer than the public one, and refuses an older one", async () => {
    const { served, folder, offer, tuf } = await line();
    await offer("0.1.0");
    const older = path.join(folder, "older");
    await cp(served, older, { recursive: true });
    await offer("0.1.1", now + minute);
    const trust = await trustIn(tuf);
    expect(await checkDeploy(served, hosted(older), trust)).toBe("0.1.1");
    expect(await refusalOf(checkDeploy(older, hosted(served), trust))).toBe("The branch served holds an older feed than the public address.");
    expect(await checkDeploy(served, hosted(path.join(folder, "absent")), trust)).toBe("0.1.1");
  });

  test("stops while the public address gives no answer or holds a root that main does not know", async () => {
    const [first, second] = [ringOf(), ringOf()];
    const { served, folder, offer, tuf } = await line([first]);
    await offer("0.1.0");
    const trust = await trustIn(tuf);
    const gone = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const address = gone.url.href;
    await gone.stop(true);
    expect(await refusalOf(checkDeploy(served, address, trust))).toContain("gives no whole answer");
    const ahead = path.join(folder, "ahead");
    await writeTrust(ahead, [first, second]);
    await cp(path.join(ahead, "roots"), path.join(ahead, "tree", "metadata"), { recursive: true });
    expect(await refusalOf(checkDeploy(served, hosted(path.join(ahead, "tree")), trust))).toContain("holds a valid root 2 that main does not hold");
  });
});

test("the trust of main holds together: a list of another root or another updater key stops each script", async () => {
  const { tuf, folder } = await line([ringOf()]);
  const other = path.join(folder, "other");
  await writeTrust(other, [ringOf()]);
  await cp(path.join(tuf), path.join(folder, "mixed"), { recursive: true });
  await cp(path.join(other, "minisign.pub"), path.join(folder, "mixed", "minisign.pub"));
  expect(await refusalOf(trustIn(path.join(folder, "mixed")))).toBe("minisign.pub is not the key that the newest list names.");
  const own = await readFile(path.join(tuf, "minisign.pub"), "utf8");
  await writeFile(path.join(folder, "mixed", "minisign.pub"), own.replace("minisign public key", "another comment"));
  expect(await refusalOf(trustIn(path.join(folder, "mixed")))).toBe("minisign.pub is not the key that the newest list names.");
  await cp(path.join(other, "roots", "1.targets.json"), path.join(tuf, "roots", "1.targets.json"));
  expect(await refusalOf(trustIn(tuf))).toBe("1.targets.json is not the list that the root 1 signed.");
});
