import { afterEach, describe, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sha256, signed } from "../tuf/metadata.ts";
import { onlineKey, type Ring, ringOf, rootOf, writeRoots, writeSource } from "./keys.fixture.ts";
import { release, renew } from "./sign.ts";
import { sizeLimit } from "./site.ts";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const registry = async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-site-"));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  const now = Date.now() - 60_000;
  const ring = ringOf();
  const [tree, roots] = [path.join(folder, "served"), path.join(folder, "roots")];
  const first = rootOf(1, ring, [ring.root[0], ring.root[1]], now);
  await writeRoots(roots, [first]);
  const next = rootOf(2, ring, [ring.root[0], ring.root[1]], now, first);
  const recipes = await writeSource(folder, "Synthetic.");
  const publish = async (at = now) => release({ tree, registry: folder, sha256: sha256(recipes), keys: { recipes: ring.recipes.signer, freshness: ring.freshness.signer }, now: at });
  const replace = async () => {
    const other: Ring = { ...ring, recipes: onlineKey(), freshness: onlineKey() };
    await writeRoots(roots, [first, rootOf(2, other, [ring.root[0], ring.root[1]], now, first)]);
    await release({ tree, registry: folder, sha256: sha256(recipes), keys: { recipes: other.recipes.signer, freshness: other.freshness.signer }, now });
  };
  return { folder, tree, roots, first: path.join(roots, "1.root.json"), recipes, replace, publish, freshness: ring.freshness.signer, rotate: () => writeRoots(roots, [first, next]) };
};

const serve = (answer: (name: string) => Response | Promise<Response>) => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => answer(new URL(request.url).pathname.replace(/^\/1\//u, "")) });
  cleanups.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}/1/`;
};

const run = async (...args: readonly string[]) => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, args[0] === "age" ? "site.ts" : "state.ts"), ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return { stdout, stderr, exitCode };
};

describe("the served file", () => {
  test("is loaded through the metadata, is empty when nothing is served, never holds what no reviewed root signed, and fails without an answer", async () => {
    const [{ folder, tree, roots, first, publish, recipes, freshness }, foreign] = await Promise.all([registry(), registry()]);
    await Promise.all([publish(), foreign.publish()]);
    const other = serve(async (name) => new Response(Bun.file(path.join(foreign.tree, "1", name))));
    const mixed = serve(async (name) => new Response(Bun.file(path.join(name.endsWith("root.json") ? tree : foreign.tree, "1", name))));
    const changed = async (change: (file: (name: string) => string) => Promise<unknown>) => {
      const copy = await mkdtemp(path.join(folder, "changed-"));
      await cp(tree, copy, { recursive: true });
      const names = await readdir(path.join(copy, "1", "metadata"));
      await change((name) => path.join(copy, "1", "metadata", names.find((held) => held.endsWith(name)) ?? name));
      return serve(async (name) => new Response(Bun.file(path.join(copy, "1", name))));
    };
    const later = async (file: string) => {
      const text = (await readFile(file, "utf8")).replace(/"expires": "\d{4}/u, '"expires": "2099');
      await writeFile(file, text);
      return sha256(text);
    };
    const targets = await changed((file) => later(file(".targets.json")));
    const snapshot = await changed(async (file) => {
      const hash = await later(file(".snapshot.json"));
      const { signed: body } = JSON.parse(await readFile(file("timestamp.json"), "utf8")) as { signed: { expires: string; meta: { "snapshot.json": { hashes: { sha256: string } } } } };
      body.meta["snapshot.json"].hashes.sha256 = hash;
      await writeFile(file("timestamp.json"), signed(body, [freshness]));
    });
    const swapped = serve(async (name) => (name.startsWith("targets/") ? new Response("{}") : new Response(Bun.file(path.join(tree, "1", name)))));
    const whole = serve(async (name) => new Response(Bun.file(path.join(tree, "1", name))));
    const none = serve(() => new Response("Not found", { status: 404 }));
    const broken = serve((name) => (name === "metadata/timestamp.json" ? new Response("{}") : new Response("", { status: 404 })));
    const down = serve(() => new Response("", { status: 503 }));
    const seen = await Promise.all(
      Object.entries({ whole, none, broken, other, mixed, targets, snapshot, swapped, down }).map(async ([name, address]) => {
        const file = path.join(folder, `${name}.json`);
        const { exitCode } = await run("newest", path.join(folder, "nothing"), address, roots, first, file);
        return [name, exitCode, await readFile(file, "utf8").catch(() => "absent")];
      }),
    );
    expect(seen).toEqual([
      ["whole", 0, Buffer.from(recipes).toString()],
      ["none", 0, ""],
      ["broken", 0, "unreadable"],
      ["other", 0, "unreadable"],
      ["mixed", 0, "unreadable"],
      ["targets", 0, "unreadable"],
      ["snapshot", 0, "unreadable"],
      ["swapped", 0, "unreadable"],
      ["down", 1, "absent"],
    ]);
  });

  test("is not loaded above the size limit", async () => {
    const { folder, tree, roots, first, publish } = await registry();
    await publish();
    const address = serve(async (name) => (name.startsWith("targets/") ? new Response(new Uint8Array(sizeLimit + 1)) : new Response(Bun.file(path.join(tree, "1", name)))));
    const file = path.join(folder, "large.json");
    const { exitCode } = await run("newest", path.join(folder, "nothing"), address, roots, first, file);
    expect({ exitCode, text: await readFile(file, "utf8") }).toEqual({ exitCode: 0, text: "unreadable" });
  });
});

test("the newest signed state is the one of the branch or of the host, and an unsigned one never counts", async () => {
  const [{ folder, tree, roots, first: firstRoot, publish }, foreign] = await Promise.all([registry(), registry()]);
  const [earlier, none, changed] = ["earlier", "none", "changed"].map((name) => path.join(folder, name));
  await publish(Date.now() - 60_000);
  await cp(tree, earlier ?? "", { recursive: true });
  await publish(Date.now() - 30_000);
  await foreign.publish();
  await cp(tree, changed ?? "", { recursive: true });
  await writeFile(path.join(changed ?? "", "1", "metadata", "1.root.json"), "{}");
  const from = (held = "") =>
    serve(async (name) => {
      const file = Bun.file(path.join(held, "1", name));
      return (await file.exists()) ? new Response(file) : new Response("Not found", { status: 404 });
    });
  const baseOf = async (held = "") => {
    const text = await readFile(path.join(held, "1", "metadata", "timestamp.json"), "utf8");
    const version = (JSON.parse(text) as { signed: { meta: { "snapshot.json": { version: number } } } }).signed.meta["snapshot.json"].version;
    return `base=${sha256(await readFile(path.join(held, "1", "metadata", `${version}.targets.json`)))}\n`;
  };
  const newest = async (held = "", open = "") => (await run("newest", held, from(open), roots, firstRoot)).stdout;
  const [first, second] = await Promise.all([baseOf(earlier), baseOf(tree)]);
  expect({
    hostBehind: await newest(tree, earlier),
    branchBehind: await newest(earlier, tree),
    foreignBranch: await newest(foreign.tree, earlier),
    foreignHost: await newest(earlier, foreign.tree),
    otherFirstRoot: await newest(earlier, changed),
    nothing: await newest(none, none),
    foreignAlone: await newest(foreign.tree, none),
  }).toEqual({ hostBehind: second, branchBehind: second, foreignBranch: first, foreignHost: first, otherFirstRoot: second, nothing: "base=none\n", foreignAlone: "base=unreadable\n" });
});

test("a timestamp is too old three days after its signature", async () => {
  const { tree, publish } = await registry();
  const age = async (days: number) => {
    await rm(tree, { recursive: true, force: true });
    await publish(Date.now() - days * 86_400_000);
    return (await run("age", serve(async (name) => new Response(Bun.file(path.join(tree, "1", name)))), "3")).exitCode;
  };
  expect([await age(0), await age(2.9), await age(3.1)]).toEqual([0, 0, 1]);
});

test("a candidate is news before the first release, with another file and with a new root, and is none when both are served", async () => {
  const { folder, tree, roots, first, recipes, publish, rotate } = await registry();
  const nowhere = serve(() => new Response("Not found", { status: 404 }));
  const [same, other] = [path.join(folder, "same.json"), path.join(folder, "other.json")];
  await Promise.all([Bun.write(same, recipes), Bun.write(other, `${Buffer.from(recipes).toString()}\n`)]);
  const news = async (file: string) => (await run("news", tree, nowhere, roots, first, file)).stdout;
  const before = await news(same);
  await publish();
  const after = [await news(same), await news(other)];
  await rotate();
  expect({ before, after, rotated: await news(same) }).toEqual({ before: "news=true\n", after: ["news=false\n", "news=true\n"], rotated: "news=true\n" });
});

test("a tree with a change that no key signed is news", async () => {
  const { folder, tree, roots, first, recipes, publish } = await registry();
  const nowhere = serve(() => new Response("Not found", { status: 404 }));
  await publish();
  const same = path.join(folder, "same.json");
  await Bun.write(same, recipes);
  const metadata = path.join(tree, "1", "metadata");
  const snapshot = path.join(metadata, (await readdir(metadata)).find((name) => name.endsWith(".snapshot.json")) ?? "");
  const text = await readFile(snapshot, "utf8");
  const news = async () => (await run("news", tree, nowhere, roots, first, same)).stdout;
  const whole = await news();
  await writeFile(snapshot, text.replace('"expires"', '"expired"'));
  const changed = await news();
  await writeFile(snapshot, "{");
  expect({ whole, changed, unreadable: await news() }).toEqual({ whole: "news=false\n", changed: "news=true\n", unreadable: "news=true\n" });
});

test("a tree that is older than the public state or not whole is neither renewed nor deployed, and only a release repairs a public state that nobody signed", async () => {
  const [{ folder, tree, roots, first, publish, rotate, freshness }, foreign] = await Promise.all([registry(), registry()]);
  const [earlier, extra, rotated, grafted] = ["earlier", "extra", "rotated", "grafted"].map((name) => path.join(folder, name));
  await publish(Date.now() - 60_000);
  await cp(tree, earlier ?? "", { recursive: true });
  await publish(Date.now() - 30_000);
  await cp(tree, extra ?? "", { recursive: true });
  await writeFile(path.join(extra ?? "", "index.html"), "foreign");
  await foreign.publish();
  await rotate();
  await cp(tree, rotated ?? "", { recursive: true });
  await cp(earlier ?? "", grafted ?? "", { recursive: true });
  for (const held of [rotated, grafted]) await cp(path.join(roots, "2.root.json"), path.join(held ?? "", "1", "metadata", "2.root.json"));
  const renewed = path.join(folder, "renewed");
  await cp(tree, renewed, { recursive: true });
  await renew(renewed, folder, freshness, Date.now());
  const from = (held = "") =>
    serve(async (name) => {
      const file = Bun.file(path.join(held, "1", name));
      return (await file.exists()) ? new Response(file) : new Response("Not found", { status: 404 });
    });
  const uses = (held = "", address: string) => Promise.all(["renew", "deploy"].map(async (use) => (await run(`check-${use}`, held, address, roots, first)).exitCode));
  expect({
    rolledBack: await uses(earlier, from(tree)),
    rolledBackRoot: await uses(tree, from(rotated)),
    grafted: await uses(grafted, from(tree)),
    dayBefore: await uses(tree, from(renewed)),
    extra: await uses(extra, from(tree)),
    same: await uses(tree, from(tree)),
    ahead: await uses(tree, from(earlier)),
    aheadRoot: await uses(rotated, from(tree)),
    none: await uses(tree, from(path.join(folder, "none"))),
    foreign: await uses(tree, from(foreign.tree)),
    down: await uses(
      tree,
      serve(() => new Response("", { status: 503 })),
    ),
  }).toEqual({ rolledBack: [1, 1], rolledBackRoot: [1, 1], grafted: [1, 1], dayBefore: [1, 1], extra: [1, 1], same: [0, 0], ahead: [0, 0], aheadRoot: [0, 0], none: [1, 0], foreign: [1, 0], down: [1, 1] });
});

test("a state that a replaced key signed for the far future does not hold the next release up", async () => {
  const { folder, tree, roots, first, publish, replace } = await registry();
  await publish(Date.now() + 300 * 86_400_000);
  const stolen = path.join(folder, "stolen");
  await cp(tree, stolen, { recursive: true });
  await rm(tree, { recursive: true, force: true });
  await replace();
  const address = serve(async (name) => {
    const file = Bun.file(path.join(stolen, "1", name));
    return (await file.exists()) ? new Response(file) : new Response("Not found", { status: 404 });
  });
  expect((await run("check-deploy", tree, address, roots, first)).exitCode).toBe(0);
});

test("the days until the devices refuse the registry come from the public state, and from the served tree while nothing signed is public", async () => {
  const [{ folder, tree, roots, first, publish }, foreign] = await Promise.all([registry(), registry()]);
  const from = (held: string) =>
    serve(async (name) => {
      const file = Bun.file(path.join(held, "1", name));
      return (await file.exists()) ? new Response(file) : new Response("Not found", { status: 404 });
    });
  const [earlier, expired, none] = ["earlier", "expired", "none"].map((name) => path.join(folder, name));
  await publish(Date.now() - 15 * 86_400_000);
  await cp(tree, expired ?? "", { recursive: true });
  await publish(Date.now() - 4 * 86_400_000);
  await cp(tree, earlier ?? "", { recursive: true });
  await publish(Date.now() - 86_400_000 / 2);
  await foreign.publish();
  const left = async (held = "", address: string) => (await run("left", held, address, roots, first)).stdout.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/u, "<date>");
  const absent = "The public address serves nothing that a reviewed root signed, so a new device gets no recipe now.";
  expect({
    open: await left(tree, from(earlier ?? "")),
    expired: await left(tree, from(expired ?? "")),
    foreign: await left(tree, from(foreign.tree)),
    down: await left(
      earlier,
      serve(() => new Response("", { status: 503 })),
    ),
    nothing: await left(none, from(none ?? "")),
  }).toEqual({
    open: "Devices accept the last signed state for 10.0 more days, until <date>.\n",
    expired: "Devices refuse the registry since <date>.\n",
    foreign: `${absent} Devices accept the last signed state for 13.5 more days, until <date>.\n`,
    down: `${absent} Devices accept the last signed state for 10.0 more days, until <date>.\n`,
    nothing: `${absent} The branch served holds no signed state either. Start publish.yml by hand.\n`,
  });
});

test("a signed number that is not lower than the clock stops the build and the renewal with the way out, and not the deployment", async () => {
  const { tree, roots, first, publish } = await registry();
  await publish(Date.now() + 3_600_000);
  const address = serve(async (name) => {
    const file = Bun.file(path.join(tree, "1", name));
    return (await file.exists()) ? new Response(file) : new Response("Not found", { status: 404 });
  });
  const attempt = async (command: string) => {
    const { exitCode, stderr } = await run(command, tree, address, roots, first);
    return { exitCode, told: stderr.includes("Check the clock of the runner.") };
  };
  expect([await attempt("newest"), await attempt("check-renew"), await attempt("check-deploy")]).toEqual([
    { exitCode: 1, told: true },
    { exitCode: 1, told: true },
    { exitCode: 0, told: false },
  ]);
});

test("a branch or a host with a broken later root still counts, as it does for a device", async () => {
  const { folder, tree, roots, first, publish, rotate } = await registry();
  await publish();
  await rotate();
  const broken = path.join(folder, "broken");
  await cp(tree, broken, { recursive: true });
  await mkdir(path.join(broken, "1", "metadata", "2.root.json"));
  const large = serve(async (name) => {
    if (name === "metadata/2.root.json") return new Response(new Uint8Array(2_000_000));
    const file = Bun.file(path.join(tree, "1", name));
    return (await file.exists()) ? new Response(file) : new Response("Not found", { status: 404 });
  });
  const none = serve(() => new Response("Not found", { status: 404 }));
  const [branch, host] = [await run("newest", broken, none, roots, first), await run("newest", path.join(folder, "nothing"), large, roots, first)];
  expect({ same: branch.stdout === host.stdout, state: /^base=[0-9a-f]{64}\n$/u.test(host.stdout) }).toEqual({ same: true, state: true });
});
