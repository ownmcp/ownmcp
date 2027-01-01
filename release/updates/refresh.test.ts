import { afterEach, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkDeploy, feedOf, follow, numberOf, sign, treeReader, trustIn } from "./feed.ts";
import { keysOf, namesIn, packageSigner, type Ring, ringOf, writeFiles, writeTrust } from "./feed.fixture.ts";
import { checkRefresh, renew, serve } from "./refresh.ts";

const now = Date.parse("2027-01-10T00:00:00Z");
const day = 86_400_000;
const timestampFile = "metadata/timestamp.json";
const folders: string[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop(true)));
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

const refusalOf = (work: Promise<unknown>) => work.then(() => "", (error: Error) => error.message);

const hosted = (tree: string) => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async ({ url }) => {
      const file = Bun.file(path.join(tree, new URL(url).pathname));
      return (await file.exists()) ? new Response(file) : new Response("", { status: 404 });
    },
  });
  servers.push(server);
  return server.url.href;
};

const line = async () => {
  const ring = ringOf();
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-refresh-test-"));
  folders.push(folder);
  const [tuf, served, open] = [path.join(folder, "tuf"), path.join(folder, "served"), path.join(folder, "open")];
  await Promise.all([served, open].map((tree) => mkdir(tree)));
  await writeTrust(tuf, [ring]);
  const from = hosted(open);
  let count = 0;
  const next = () => path.join(folder, `out-${(count += 1)}`);
  const release = async (version: string, at: number, keys: Ring = ring) => {
    const [files, out] = [next(), next()];
    const { expected } = await writeFiles(files, version);
    const trust = await trustIn(tuf);
    const admitted = numberOf(await feedOf(treeReader(served), trust).catch(() => undefined));
    await sign({ served, admitted, files, expected, out, trust, keys: keysOf(keys), signPackage: packageSigner(keys), now: at });
    await follow(served, out, await trustIn(tuf));
  };
  const deploy = () => cp(served, open, { recursive: true });
  const signAt = async (at: number, keys: Ring = ring) => {
    const file = next();
    await writeFile(file, await renew({ served, from, trust: await trustIn(tuf), key: keysOf(keys).timestamp, now: at }));
    return file;
  };
  const put = async (file: string) => serve(served, file, await trustIn(tuf));
  const feed = async () => feedOf(treeReader(served), await trustIn(tuf));
  return { ring, tuf, served, open, from, release, deploy, signAt, put, feed };
};

const contentsOf = async (tree: string) => Object.fromEntries(await Promise.all((await namesIn(tree)).map(async (name) => [name, await readFile(path.join(tree, name), "utf8")] as const)));

describe("a refresh", () => {
  test("gives the feed 14 more days, changes timestamp.json alone and may be deployed", async () => {
    const { served, from, tuf, release, deploy, signAt, put, feed } = await line();
    await release("0.1.0", now);
    await deploy();
    const before = await contentsOf(served);
    expect(await put(await signAt(now + day))).toBe("news");
    const after = await contentsOf(served);
    expect(Object.keys({ ...before, ...after }).filter((name) => before[name] !== after[name])).toEqual([timestampFile]);
    expect({ version: (await feed())?.version, expires: (await feed())?.timestamp.signed.expires }).toEqual({ version: "0.1.0", expires: "2027-01-25T00:00:00Z" });
    expect(await checkDeploy(served, from, await trustIn(tuf))).toBe("0.1.0");
  });

  test("repairs a feed that the apps already refuse", async () => {
    const { release, deploy, signAt, put, feed } = await line();
    await release("0.1.0", now);
    await deploy();
    expect(await put(await signAt(now + 40 * day))).toBe("news");
    expect((await feed())?.timestamp.signed.expires).toBe("2027-03-05T00:00:00Z");
  });

  test("finishes a stop whose deployment died", async () => {
    const { served, from, tuf, release, deploy, signAt, put } = await line();
    await release("0.1.0", now);
    await release("0.1.1", now + day);
    await deploy();
    await release("0.1.0", now + 2 * day);
    expect(await put(await signAt(now + 3 * day))).toBe("news");
    expect(await checkRefresh(served, from, await trustIn(tuf))).toBe("0.1.0");
  });

  test("may put the same timestamp.json twice, as after a killed run", async () => {
    const { release, deploy, signAt, put } = await line();
    await release("0.1.0", now);
    await deploy();
    const file = await signAt(now + day);
    expect([await put(file), await put(file)]).toEqual(["news", "served"]);
  });
});

describe("a refresh stops", () => {
  test("without a served feed", async () => {
    const { signAt } = await line();
    expect(await refusalOf(signAt(now))).toContain("The branch served holds no feed.");
  });

  test("when a release or a newer refresh came between its signing and its rerun", async () => {
    const { release, deploy, signAt, put, feed } = await line();
    await release("0.1.0", now);
    await deploy();
    const [late, newer] = [await signAt(now + day), await signAt(now + 2 * day)];
    await put(newer);
    const refusal = "The branch served has changed since this run signed. Start refresh.yml again.";
    expect(await refusalOf(put(late))).toBe(refusal);
    const beforeRelease = await signAt(now + 4 * day);
    await release("0.1.1", now + 3 * day);
    expect(await refusalOf(put(beforeRelease))).toBe(refusal);
    expect((await feed())?.version).toBe("0.1.1");
  });

  test("for a version that no release has brought to the apps, also before its deployment", async () => {
    const { served, from, tuf, release, deploy, signAt } = await line();
    const refusals = async (at: number) => [await refusalOf(signAt(at)), await refusalOf(checkRefresh(served, from, await trustIn(tuf)))];
    const refusal = (version: string, open: string) => `The branch served offers ${version}, and the public address offers ${open}. Only publish.yml brings a new version to the apps. Rerun the failed jobs of the run that signed ${version}. If ${version} was stopped, start publish.yml with offer: <last good version>.`;
    await release("0.1.9", now);
    const none = 'The public address offers no feed that the apps accept. Start refresh.yml again. If this repeats, follow "When the feed is red" in release/README.md.';
    expect(await refusals(now + day)).toEqual([none, none]);
    await deploy();
    await release("0.1.10", now + day);
    expect(await refusals(now + 2 * day)).toEqual([refusal("0.1.10", "0.1.9"), refusal("0.1.10", "0.1.9")]);
  });

  test("while the public address gives no answer, and names no offer", async () => {
    const { served, tuf, release } = await line();
    await release("0.1.0", now);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: ({ url }) => new Response("", { status: url.endsWith(timestampFile) ? 503 : 404 }) });
    servers.push(server);
    const refusal = await refusalOf(checkRefresh(served, server.url.href, await trustIn(tuf)));
    expect(refusal).toMatch(/^The public address gave no answer\. \S+ answers 503\. Start refresh\.yml again\.$/u);
  });

  test("for a feed that is older than the public one", async () => {
    const { served, open, release, deploy, signAt } = await line();
    await release("0.1.0", now);
    const old = `${open}-old`;
    await cp(served, old, { recursive: true });
    await release("0.1.1", now + day);
    await deploy();
    await rm(served, { recursive: true });
    await cp(old, served, { recursive: true });
    expect(await refusalOf(signAt(now + 2 * day))).toBe("The branch served holds an older feed than the public address.");
  });

  test("for new keys on main that no feed offers yet, and names the offer that brings them", async () => {
    const { ring, tuf, release, deploy, signAt, put } = await line();
    await release("0.1.0", now);
    await deploy();
    const next = ringOf(ring);
    await writeTrust(tuf, [ring, next]);
    expect(await refusalOf(signAt(now + day, next))).toBe("The root 1 of the feed names another timestamp key than the environment app-refresh holds. Start publish.yml with offer: 0.1.0.");
    await release("0.1.0", now + day, next);
    expect(await put(await signAt(now + 2 * day, next))).toBe("news");
  });

  test("when the clock of the runner stands before the served number", async () => {
    const { release, deploy, signAt } = await line();
    await release("0.1.0", now);
    await deploy();
    expect(await refusalOf(signAt(now))).toContain("is not lower than this second");
  });

  test("for a timestamp.json that a foreign key signed", async () => {
    const { served, release, deploy, signAt, put } = await line();
    await release("0.1.0", now);
    await deploy();
    const file = await signAt(now + day);
    const text = await readFile(file, "utf8");
    await writeFile(file, text.replace(/"sig": "[0-9a-f]{8}/u, '"sig": "00000000'));
    const before = await contentsOf(served);
    expect(await refusalOf(put(file))).toBe("No reviewed root that it serves names the keys that signed it.");
    expect(await contentsOf(served)).toEqual(before);
  });
});
