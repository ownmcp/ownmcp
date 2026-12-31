import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { canonical, type Json, sha256, signerOf } from "../tuf/metadata.ts";
import { copyMacbook, type Fault, type Line, lines, lose, type Macbook, newMacbook, startAgain } from "./macbook.fixture.ts";
import { reviewedRoots } from "./root.ts";
import { ed25519Of } from "./site.ts";

const frame = (edge: string) => `-----${edge} PRIVATE KEY-----`;

type List = { readonly signed: { readonly version: number; readonly expires: string; readonly delegations: { readonly keys: Readonly<Record<string, Json>>; readonly roles: readonly { readonly name: string; readonly keyids: readonly string[] }[] }; readonly targets: Readonly<Record<string, { readonly hashes: { readonly sha256: string }; readonly custom: { readonly keyId: string } }>> }; readonly signatures: readonly { readonly keyid: string; readonly sig: string }[] };

describe.skipIf(process.platform === "win32")("the keys", () => {
  let work = "";
  let made: Macbook;
  beforeAll(async () => {
    work = await mkdtemp(path.join(tmpdir(), "ownmcp-keys-"));
    made = await newMacbook(path.join(work, "made"));
    expect((await made.keys("make")).stderr).toBe("");
  });
  afterAll(() => rm(work, { recursive: true, force: true }));

  const place = () => mkdtemp(path.join(work, "macbook-"));
  const fresh = async () => newMacbook(await place());
  const copy = async () => copyMacbook(made, await place());

  const rootsOf = async ({ release }: Macbook, line: Line) => (await reviewedRoots(path.join(release[line], "roots"), path.join(release[line], "root.json"))).map(({ signed }) => signed);
  const rolesOf = async (macbook: Macbook, line: Line) => (await rootsOf(macbook, line)).map(({ roles }) => Object.fromEntries(Object.entries(roles ?? {}).map(([name, role]) => [name, role?.keyids[0] ?? ""])));
  const listOf = async ({ release }: Macbook, version: number) => JSON.parse(await readFile(path.join(release.updates, "roots", `${version}.targets.json`), "utf8")) as List;
  const keyidOf = (text: string) => signerOf(createPrivateKey({ key: Buffer.from(text, "hex"), format: "der", type: "pkcs8" })).keyid;
  const heldIn = async ({ heldIn: held }: Macbook, line: Line) => {
    const [vault, keychain] = await Promise.all([held("vault", line), held("keychain", line)]);
    expect(vault.map(({ folder }) => folder)).toEqual(vault.map(() => "MacBook only"));
    for (const { name, text } of [...vault, ...keychain]) expect(name).toBe(`OwnMCP root key (${line}, ${keyidOf(text).slice(0, 8)})`);
    return { vault: vault.map(({ text }) => keyidOf(text)), keychain: keychain.map(({ text }) => keyidOf(text)) };
  };
  const filesIn = async (folder: string) => {
    const entries = (await readdir(folder, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    return Promise.all(entries.map(async ({ parentPath, name }) => [path.relative(folder, path.join(parentPath, name)), await readFile(path.join(parentPath, name), "utf8")] as const));
  };
  const publicFiles = async (macbook: Macbook) => Object.fromEntries((await filesIn(macbook.checkout)).filter(([name]) => /\.(?:json|pub)$/u.test(name)));

  const secretsIn = async ({ state }: Macbook) => {
    const inputs = await readFile(path.join(state, "inputs"), "utf8");
    const pems = (inputs.match(new RegExp(`${frame("BEGIN")}\n\\S+\n${frame("END")}`, "gu")) ?? []).map((pem) => createPrivateKey(pem));
    const roots = (inputs.match(/[0-9a-f]{96}/gu) ?? []).map((hex) => createPrivateKey({ key: Buffer.from(hex, "hex"), format: "der", type: "pkcs8" }));
    const updaters = inputs.match(/^[A-Za-z0-9+/=]{200,}/gmu) ?? [];
    const formsOf = (key: (typeof pems)[number]) => {
      const der = key.export({ format: "der", type: "pkcs8" });
      return [der, der.subarray(16)].flatMap((bytes) => (["hex", "base64", "base64url"] as const).map((form) => bytes.toString(form)));
    };
    const plain = updaters.map((text) => Buffer.from(text, "base64").toString().split("\n")[1] ?? "");
    return { counts: [new Set(roots.map((key) => formsOf(key)[0])).size, pems.length, updaters.length], forms: [...[...pems, ...roots].flatMap(formsOf), ...updaters, ...plain] };
  };
  const leaksIn = async (macbook: Macbook, output: string) => {
    const { forms } = await secretsIn(macbook);
    const places = [["arguments", await macbook.calls()], ["output", output], ...(await filesIn(macbook.checkout))] as const;
    return places.filter(([, text]) => forms.some((form) => text.toLowerCase().includes(form.toLowerCase()))).map(([name]) => name);
  };

  test("make two roots of one key each and the first list, and stand in the vault, the keychain and the environments", async () => {
    const [[registry], [updates], list] = [await rolesOf(made, "registry"), await rolesOf(made, "updates"), await listOf(made, 1)];
    const keyid = async (environment: string, name: string) => (await made.secret(environment, name)).keyid;
    const recipes = await keyid("registry-publish", "REGISTRY_RECIPES_KEY");
    const [freshness, timestamp, releases] = [await keyid("registry-publish", "REGISTRY_FRESHNESS_KEY"), await keyid("app-release", "UPDATES_TIMESTAMP_KEY"), await keyid("app-release", "UPDATES_RELEASES_KEY")];
    expect([registry, updates]).toEqual([
      { root: registry?.["root"] ?? "", targets: recipes, snapshot: recipes, timestamp: freshness },
      { root: updates?.["root"] ?? "", targets: updates?.["root"] ?? "", snapshot: await keyid("app-release", "UPDATES_SNAPSHOT_KEY"), timestamp },
    ]);
    expect([await keyid("registry-refresh", "REGISTRY_FRESHNESS_KEY"), await keyid("app-refresh", "UPDATES_TIMESTAMP_KEY"), registry?.["root"] === updates?.["root"]]).toEqual([freshness, timestamp, false]);
    for (const [line, roles] of [["registry", registry], ["updates", updates]] as const) expect(await heldIn(made, line)).toEqual({ vault: [roles?.["root"] ?? ""], keychain: [roles?.["root"] ?? ""] });
    const [signature] = list.signatures;
    const [root] = await rootsOf(made, "updates");
    expect(verify(null, Buffer.from(canonical(list.signed as unknown as Json)), ed25519Of(root?.keys?.[updates?.["root"] ?? ""]?.keyval.public ?? ""), Buffer.from(signature?.sig ?? "", "hex"))).toBe(true);
    const updater = await readFile(path.join(made.release.updates, "minisign.pub"));
    expect({ expires: list.signed.expires, releases: [Object.keys(list.signed.delegations.keys), list.signed.delegations.roles.map(({ name, keyids }) => [name, ...keyids])], updater: list.signed.targets["updater/minisign.pub"] }).toMatchObject({
      expires: root?.expires ?? "",
      releases: [[releases], [["releases", releases]]],
      updater: { hashes: { sha256: sha256(updater) }, custom: { keyId: Buffer.from(updater.toString().split("\n")[1] ?? "", "base64").subarray(2, 10).reverse().toString("hex").toUpperCase() } },
    });
  });

  test("reach no argument, no output and no file", async () => {
    const macbook = await fresh();
    let output = "";
    for (const words of ["make", "check", "renew registry --root --online", "renew updates --root --online"]) {
      const { exitCode, stdout, stderr } = await macbook.keys(words);
      expect({ words, exitCode }).toEqual({ words, exitCode: 0 });
      output += stdout + stderr;
    }
    expect((await secretsIn(macbook)).counts).toEqual([4, 14, 2]);
    expect(await leaksIn(macbook, output)).toEqual([]);
  });

  test.each([
    ["vault-run create", /^Storing OwnMCP root key \(registry, [0-9a-f]{8}\) in the vault failed: vault-run ended with 1\.$/u],
    ["security -i", /^Storing OwnMCP root key \(registry, [0-9a-f]{8}\) in the keychain failed: security ended with 1\.$/u],
    ["gh secret set", /^Handing REGISTRY_RECIPES_KEY to registry-publish failed: gh ended with 1\.$/u],
  ] as const)("stay out of the error when the command %s fails and prints its input", async (call, wanted) => {
    const macbook = await fresh();
    const { exitCode, stdout, stderr } = await macbook.keys("make", { fault: { call, end: 1 } });
    expect({ exitCode, named: wanted.test(stderr), stderr }).toEqual({ exitCode: 1, named: true, stderr });
    expect((await secretsIn(macbook)).forms.length).toBeGreaterThan(0);
    expect(await leaksIn(macbook, stdout + stderr)).toEqual([]);
  });

  test.each(["vault", "keychain"] as const)("become no root when the copy in the %s differs", async (changed) => {
    const macbook = await fresh();
    const before = await publicFiles(macbook);
    const { exitCode, stderr } = await macbook.keys("make", { changed });
    const [entry] = await macbook.heldIn("vault", "registry");
    expect({ exitCode, stderr }).toEqual({ exitCode: 1, stderr: `The copy in the ${changed} does not read back as ${entry?.name}. Its entry in the vault is bw://${path.basename(entry?.place ?? "")}/password.` });
    expect({ files: await publicFiles(macbook), given: (await macbook.calls()).includes("secret set") }).toEqual({ files: before, given: false });
  });

  test("of make are complete after a stop at any step and a second start", async () => {
    const { steps } = await (await fresh()).keys("make");
    const seen = await Promise.all(
      Array.from({ length: steps }, async (_, index) => {
        const macbook = await fresh();
        const [stopped, again] = [await macbook.keys("make", { stopAfter: index + 1 }), await macbook.keys("make")];
        const [registry, updates, recipes, snapshot] = [await rolesOf(macbook, "registry"), await rolesOf(macbook, "updates"), await macbook.secret("registry-publish", "REGISTRY_RECIPES_KEY"), await macbook.secret("app-release", "UPDATES_SNAPSHOT_KEY")];
        const keyids = { registry: registry.map(({ root }) => root), updates: updates.map(({ root }) => root) };
        expect([await heldIn(macbook, "registry"), await heldIn(macbook, "updates")]).toEqual([{ vault: keyids.registry, keychain: keyids.registry }, { vault: keyids.updates, keychain: keyids.updates }] as never);
        return [stopped.exitCode === 0, again.exitCode, registry.length, updates.length, registry[0]?.["targets"] === recipes.keyid, updates[0]?.["snapshot"] === snapshot.keyid];
      }),
    );
    expect({ steps, seen }).toEqual({ steps: 14, seen: seen.map(() => [false, 0, 1, 1, true, true]) });
  });

  test.each([["registry", 3], ["updates", 3]] as const)("of a new root for %s are complete after a stop at any step and a second start, beside the old one", async (line, steps) => {
    for (let stopAfter = 1; stopAfter <= steps; stopAfter += 1) {
      const macbook = await copy();
      const [stopped, again] = [await macbook.keys(`renew ${line} --root`, { stopAfter }), await macbook.keys(`renew ${line} --root`)];
      const keyids = (await rolesOf(macbook, line)).map(({ root }) => root ?? "");
      expect([stopped.exitCode === 0, stopped.steps, again.exitCode, new Set(keyids).size]).toEqual([false, stopAfter, 0, 2]);
      expect(await heldIn(macbook, line)).toEqual({ vault: keyids, keychain: keyids });
    }
    expect((await (await copy()).keys(`renew ${line} --root`)).steps).toBe(steps);
  });

  test("stay as they are when make meets two real roots", async () => {
    const macbook = await copy();
    const [files, calls] = [await publicFiles(macbook), await macbook.calls()];
    const { exitCode, stderr } = await macbook.keys("make");
    expect({ exitCode, stderr, calls: await macbook.calls(), files: await publicFiles(macbook) }).toEqual({ exitCode: 1, stderr: "Both root.json files are real roots, so make changed nothing. Use renew.", calls, files });
  });

  test.each([["registry", "updates", 3], ["updates", "registry", 5]] as const)("of a lost line %s are made again beside the online keys before it and the whole line %s", async (line, other, given) => {
    const macbook = await copy();
    const stateOf = async () => ({ secrets: Object.fromEntries(await filesIn(path.join(macbook.state, "secrets"))), held: await heldIn(macbook, other), files: await filesIn(path.join(macbook.release[other], "roots")), first: await readFile(path.join(macbook.release[other], "root.json"), "utf8") });
    const before = await stateOf();
    const [lost] = await rolesOf(macbook, line);
    await startAgain(macbook, line);
    expect(await macbook.keys("make")).toMatchObject({ exitCode: 0, stderr: "" });
    const { secrets, ...after } = await stateOf();
    const added = Object.keys(secrets).filter((name) => !(name in before.secrets));
    expect({ ...after, secrets: Object.fromEntries(Object.entries(secrets).filter(([name]) => name in before.secrets)) }).toEqual(before);
    expect({ given: added.length, elsewhere: added.filter((name) => !/^[a-z]+-[a-z]+-2 /u.test(name)) }).toEqual({ given, elsewhere: [] });
    const roots = await rolesOf(macbook, line);
    expect([roots.length, Object.entries(roots[0] ?? {}).filter(([name, keyid]) => lost?.[name] === keyid)]).toEqual([1, []]);
  });

  test("of the vault that differ are written again from the keychain, and the same new root key goes on", async () => {
    const macbook = await copy();
    const { stderr } = await macbook.keys("renew registry --root", { changed: "vault" });
    const [, name = "", reference = ""] = /read back as (.+)\. Its entry in the vault is (\S+)\.$/u.exec(stderr) ?? [];
    expect(await macbook.shell(`security find-generic-password -s "${name}" -w | vault-run edit ${reference} --password-stdin`)).toBe(0);
    expect(await macbook.keys("renew registry --root")).toMatchObject({ exitCode: 0, stderr: "" });
    const keyids = (await rolesOf(macbook, "registry")).map(({ root }) => root ?? "");
    expect([keyids.length, keyids[1]?.slice(0, 8), await heldIn(macbook, "registry")]).toEqual([2, /, ([0-9a-f]{8})\)$/u.exec(name)?.[1], { vault: keyids, keychain: keyids }]);
  });

  test("are taken again when the vault is gone while they are read back, and the error names that", async () => {
    const macbook = await copy();
    const { exitCode, stderr } = await macbook.keys("renew registry --root", { fault: { call: "vault-run read", nth: 3, end: 10 } });
    expect({ exitCode, named: /^Reading OwnMCP root key \(registry, [0-9a-f]{8}\) from the vault failed: vault-run ended with 10\.$/u.test(stderr), stderr }).toEqual({ exitCode: 1, named: true, stderr });
    expect((await macbook.keys("renew registry --root")).exitCode).toBe(0);
    const keyids = (await rolesOf(macbook, "registry")).map(({ root }) => root ?? "");
    expect([keyids.length, await heldIn(macbook, "registry")]).toEqual([2, { vault: keyids, keychain: keyids }]);
  });

  const foreign = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("hex");
  const waiting = /^More than one key waits for the next root of registry: /u;
  test.each<readonly [string, string, Fault["end"], RegExp]>([
    ["vault-run find", "fails", 10, /^The search in the vault failed: /u],
    ["vault-run find", "is killed", "killed", /^The search in the vault failed: /u],
    ["vault-run read", "fails", 10, /^Reading OwnMCP root key \(registry, [0-9a-f]{8}\) from the vault failed: /u],
    ["vault-run read", "is killed", "killed", /^Reading OwnMCP root key \(registry, [0-9a-f]{8}\) from the vault failed: /u],
    ["vault-run read", "answers without a key", { says: "no key" }, /^The vault entry OwnMCP root key \(registry, [0-9a-f]{8}\), \S+, holds no key\.$/u],
    ["vault-run read", "answers with a foreign key", { says: foreign }, waiting],
    ["security find-generic-password", "fails", 36, /^Reading the keychain failed: /u],
    ["security find-generic-password", "is killed", "killed", /^Reading the keychain failed: /u],
    ["security find-generic-password", "answers without a key", { says: "" }, /^The keychain entry ownmcp-root-registry holds no key\.$/u],
    ["security find-generic-password", "answers with a foreign key", { says: foreign }, waiting],
  ])("of a stopped make are followed by no second key when %s %s", async (call, _, end, wanted) => {
    const macbook = await fresh();
    await macbook.keys("make", { stopAfter: 3 });
    const before = { held: await heldIn(macbook, "registry"), files: await publicFiles(macbook) };
    const { exitCode, stderr } = await macbook.keys("make", { fault: { call, end } });
    expect({ exitCode, named: wanted.test(stderr), stderr, held: await heldIn(macbook, "registry"), files: await publicFiles(macbook) }).toEqual({ exitCode: 1, named: true, stderr, ...before });
    expect((await macbook.keys("make")).exitCode).toBe(0);
    expect([await heldIn(macbook, "registry"), (await rolesOf(macbook, "registry")).map(({ root }) => root ?? "")]).toEqual([before.held, before.held.vault]);
  });

  test.each([["vault-run create", 1], ["vault-run edit", 2], ["security -i", 3], ["gh secret set", 7]] as const)("are complete after a second make when %s was killed behind its work", async (call, steps) => {
    const macbook = await fresh();
    const stopped = await macbook.keys("make", { fault: { call, nth: 1, actsFirst: true, end: "killed" } });
    expect([stopped.exitCode, stopped.steps, (await macbook.keys("make")).exitCode]).toEqual([1, steps, 0]);
    for (const line of lines) {
      const keyids = (await rolesOf(macbook, line)).map(({ root }) => root ?? "");
      expect([keyids.length, await heldIn(macbook, line)]).toEqual([1, { vault: keyids, keychain: keyids }]);
    }
  });

  test.each(["vault", "keychain"] as const)("of a stopped make are taken from the other place when the %s has lost its copy", async (place) => {
    const macbook = await fresh();
    await macbook.keys("make", { stopAfter: 3 });
    const kept = await heldIn(macbook, "registry");
    await lose(macbook, "registry", [place]);
    expect((await macbook.keys("make")).exitCode).toBe(0);
    expect([await heldIn(macbook, "registry"), (await rolesOf(macbook, "registry")).map(({ root }) => root ?? "")]).toEqual([kept, kept.vault]);
  });

  test("come back from the other place when one copy is lost, and a root without any copy is named", async () => {
    const macbook = await copy();
    const files = await publicFiles(macbook);
    const before = await heldIn(macbook, "updates");
    for (const place of ["vault", "keychain"] as const) {
      await lose(macbook, "updates", [place]);
      expect((await macbook.keys("check")).exitCode).toBe(0);
      expect(await heldIn(macbook, "updates")).toEqual(before);
    }
    const [entry] = await macbook.heldIn("vault", "updates");
    await lose(macbook, "updates", ["vault", "keychain"]);
    const { exitCode, stderr } = await macbook.keys("check");
    expect({ exitCode, stderr, files: await publicFiles(macbook) }).toEqual({ exitCode: 1, stderr: `Neither the vault nor the keychain gives ${entry?.name}.`, files });
  });

  test("are found in the vault beside a user name, notes and an address, without a second entry", async () => {
    const macbook = await copy();
    for (const line of lines) for (const { place: folder } of await macbook.heldIn("vault", line)) for (const part of ["username", "notes", "uri"]) await writeFile(path.join(folder, part), part);
    const before = await Promise.all(lines.map((line) => heldIn(macbook, line)));
    expect([(await macbook.keys("check")).exitCode, await Promise.all(lines.map((line) => heldIn(macbook, line)))]).toEqual([0, before]);
  });

  test("sign from the keychain while the vault is gone, and check ends red", async () => {
    const macbook = await copy();
    const fault = { call: "vault-run", end: 10 };
    const [renewed, checked] = [await macbook.keys("renew updates", { fault }), await macbook.keys("check", { fault })];
    expect([renewed.exitCode, (await rootsOf(macbook, "updates")).length, checked.exitCode, checked.stderr]).toEqual([0, 2, 1, "The sync of the vault failed: vault-run ended with 10."]);
  });

  test("change with a new root only as far as the options say, and the list of the updates goes along", async () => {
    const macbook = await copy();
    const now = Date.parse("2024-02-29T12:00:00Z");
    for (const words of ["renew registry", "renew registry --online", "renew registry --root", "renew updates", "renew updates --online", "renew updates --root"]) expect(await macbook.keys(words, { now })).toMatchObject({ exitCode: 0, stderr: "" });
    const changes = async (line: Line) => {
      const roles = await rolesOf(macbook, line);
      return roles.slice(1).map((next, index) => Object.keys(next).filter((name) => next[name] !== roles[index]?.[name]).toSorted());
    };
    expect({ registry: await changes("registry"), updates: await changes("updates") }).toEqual({ registry: [[], ["snapshot", "targets", "timestamp"], ["root"]], updates: [[], ["snapshot", "timestamp"], ["root", "targets"]] });
    const lists = await Promise.all([1, 2, 3, 4].map((version) => listOf(macbook, version)));
    const [first, renewed, online, root] = lists.map(({ signed: { delegations, targets } }) => canonical([delegations, targets] as unknown as Json));
    expect([first === renewed, renewed === online, online === root]).toEqual([true, false, true]);
    const roots = await rootsOf(macbook, "updates");
    expect(lists.map(({ signed, signatures }) => [signed.version, signed.expires, signatures[0]?.keyid])).toEqual(roots.map(({ version, expires, roles }) => [version, expires, roles?.["targets"]?.keyids[0]]));
    expect(roots.at(-1)?.expires).toBe("2026-02-28T00:00:00Z");
  });

  test("end on 2027-12-01 at the latest, for a first root and for each new one", async () => {
    const macbook = await fresh();
    for (const [words, clock] of [["make", "2026-12-31T00:00:00Z"], ["renew registry", "2027-11-30T23:59:59Z"], ["renew updates --root --online", "2027-11-30T23:59:59Z"]] as const) expect(await macbook.keys(words, { now: Date.parse(clock) })).toMatchObject({ exitCode: 0, stderr: "" });
    const ends = async (line: Line) => (await rootsOf(macbook, line)).map(({ expires }) => expires);
    const lists = (await Promise.all([1, 2].map((version) => listOf(macbook, version)))).map(({ signed }) => signed.expires);
    const end = "2027-12-01T00:00:00Z";
    expect({ registry: await ends("registry"), updates: await ends("updates"), lists }).toEqual({ registry: [end, end], updates: [end, end], lists: [end, end] });
  });

  test("get no root from 2027-12-01 on, and nothing changes", async () => {
    const now = Date.parse("2027-12-01T00:00:00Z");
    const stateOf = async (macbook: Macbook) => ({ files: await publicFiles(macbook), held: await Promise.all(lines.map((line) => heldIn(macbook, line))), calls: await macbook.calls() });
    for (const [macbook, words] of [[await fresh(), "make"], ...(await Promise.all(["renew registry", "renew registry --online", "renew updates", "renew updates --root --online"].map(async (renew) => [await copy(), renew] as const)))] as const) {
      const before = await stateOf(macbook);
      const { exitCode, stderr } = await macbook.keys(words, { now });
      expect({ words, exitCode, stderr, ...(await stateOf(macbook)) }).toEqual({ words, exitCode: 1, stderr: "A root of Ed25519 keys ends on 2027-12-01 at the latest, and that day has come. Nothing changed.", ...before });
    }
  });

  test("sign no list again that somebody changed", async () => {
    const macbook = await copy();
    const file = path.join(macbook.release.updates, "roots", "1.targets.json");
    await writeFile(file, (await readFile(file, "utf8")).replace(/(?<="keyId": ")[0-9A-F]{16}/u, "0".repeat(16)));
    const before = await publicFiles(macbook);
    const { exitCode, stderr } = await macbook.keys("renew updates");
    expect({ exitCode, stderr, files: await publicFiles(macbook) }).toEqual({ exitCode: 1, stderr: "release/tuf/roots/1.targets.json is not the list that root 1 signed.", files: before });
  });

  test("wait until each environment on GitHub takes the branch main alone and needs no approval", async () => {
    const macbook = await fresh();
    const tried = async (name: string, form: Parameters<Macbook["setEnvironment"]>[1]) => {
      await macbook.setEnvironment(name, form);
      const { stderr } = await macbook.keys("make");
      await macbook.setEnvironment(name);
      return stderr;
    };
    const [publish, refresh, release, daily] = ["ownmcp-integrations/registry/environments/registry-publish", "ownmcp-integrations/registry/environments/registry-refresh", "ownmcp/ownmcp/environments/app-release", "ownmcp/ownmcp/environments/app-refresh"] as const;
    expect([await tried(publish, { reviewers: 1 }), await tried(refresh, { branches: [] }), await tried(release, { branches: ["main", "next"] }), await tried(release, { branches: ["*"] }), await tried(daily, { type: "tag" }), await tried(daily, { reviewers: 1 })]).toEqual([
      "The environment registry-publish of ownmcp-integrations/registry must wait for no approval.",
      "The environment registry-refresh of ownmcp-integrations/registry must take the branch main alone.",
      "The environment app-release of ownmcp/ownmcp must take the branch main alone.",
      "The environment app-release of ownmcp/ownmcp must take the branch main alone.",
      "The environment app-refresh of ownmcp/ownmcp must take the branch main alone.",
      "The environment app-refresh of ownmcp/ownmcp must wait for no approval.",
    ]);
    expect((await macbook.calls()).split("\n").filter((call) => call !== "" && !call.startsWith("gh api "))).toEqual([]);
  });

  test("are left alone by a command with an unknown word", async () => {
    const macbook = await copy();
    const before = await macbook.calls();
    expect([(await macbook.keys("make registry")).exitCode, (await macbook.keys("renew")).exitCode, (await macbook.keys("renew both")).exitCode, (await macbook.keys("renew updates --rot")).exitCode, await macbook.calls()]).toEqual([2, 2, 2, 2, before]);
  });

  test("for the updater come from the installed tool of Tauri, and its signature fits the public half", async () => {
    const macbook = await fresh();
    const desktop = path.join(macbook.checkout, "apps", "desktop");
    await rm(desktop, { recursive: true });
    await symlink(path.join(import.meta.dir, "..", "..", "apps", "desktop"), desktop);
    expect((await macbook.keys("make")).stderr).toBe("");
    const file = path.join(work, "update");
    await writeFile(file, "an update");
    const key = await readFile(path.join(macbook.state, "secrets", "app-release UPDATES_MINISIGN_KEY"), "utf8");
    const signer = Bun.spawn([process.execPath, "run", "--cwd", desktop, "tauri", "signer", "sign", "-p", "", "--app-version", "1.0.0", file], { env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: key }, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    expect(await signer.exited).toBe(0);
    const bytes = (text: string) => Buffer.from(text.split("\n")[1] ?? "", "base64");
    const signature = bytes(Buffer.from(await readFile(`${file}.sig`, "utf8"), "base64").toString());
    const open = bytes(await readFile(path.join(macbook.release.updates, "minisign.pub"), "utf8"));
    const half = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: open.subarray(10).toString("base64url") }, format: "jwk" });
    expect({ id: signature.subarray(2, 10), fits: verify(null, createHash("blake2b512").update("an update").digest(), half, signature.subarray(10)) }).toEqual({ id: open.subarray(2, 10), fits: true });
  });
});
