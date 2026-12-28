import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createECDH, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { chmod, copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { canonical, type Json, keyObject, sha256 } from "../tuf/metadata.ts";
import { type Codes, keySessions, type Line, lines, type Papers, runPaper, type Slots, softEnclave } from "./ceremony.fixture.ts";
import { end, secureEnclave, start } from "./ceremony.ts";
import { offlineKey, onlineKey } from "./keys.fixture.ts";
import { checkChain } from "./root.ts";

type Keys = Readonly<Record<string, { readonly keyval: { readonly public: string } }>>;
type RootBody = { readonly version: number; readonly expires: string; readonly keys: Keys; readonly roles: Readonly<Record<"root" | "targets" | "snapshot" | "timestamp", { readonly keyids: readonly string[]; readonly threshold: number }>> };
type Signed<Body> = { readonly signed: Body; readonly signatures: readonly { readonly keyid: string; readonly sig: string }[] };
type Sessions = Awaited<ReturnType<typeof keySessions>>;
type Paper = Awaited<ReturnType<typeof runPaper>>;

const grouped = /[0-9a-f]{4}( [0-9a-f]{4}){8}/u;
const wiped = "\u001b[2J\u001b[3J\u001b[H";
const refusal = ({ exitCode, screen }: Paper) => (exitCode === 1 ? screen.replaceAll(new RegExp(grouped, "gu"), "<paper>").split("\n").findLast((line, index, all) => all[index + 1] === "Nothing was signed.") : `exit ${exitCode}`);
const statesIn = ({ screen }: Paper, state: "NEW" | "stays") => [...screen.matchAll(/^ {2}(.+?) +(NEW|stays)$/gmu)].flatMap(([, name, found]) => (found === state ? [name] : []));
const scalarOf = (line: Line, paper: string) => createHash("sha256").update(`ownmcp root key 1 ${line} ${paper.replaceAll(" ", "").slice(0, 32)}`).digest("hex");
const paperKey = (line: Line, paper: string) => {
  const pair = createECDH("prime256v1");
  pair.setPrivateKey(scalarOf(line, paper), "hex");
  const url = (bytes: Buffer) => bytes.toString("base64url");
  const key = createPrivateKey({ key: { kty: "EC", crv: "P-256", d: url(Buffer.from(scalarOf(line, paper), "hex")), x: url(pair.getPublicKey().subarray(1, 33)), y: url(pair.getPublicKey().subarray(33)) }, format: "jwk" });
  return createPublicKey(key).export({ format: "pem", type: "spki" }).toString();
};

describe.skipIf(process.platform === "win32")("a key session", () => {
  let work = "";
  let sessions: Sessions;
  let first = "";
  let made: Paper;
  let papers: Papers;
  let two = "";
  let three = "";

  const rootIn = async (folder: string, line: Line, version: number) => JSON.parse(await readFile(path.join(folder, line, `${version}.root.json`), "utf8")) as Signed<RootBody>;
  const keysIn = async (folder: string, line: Line, version: number) => {
    const { signed } = await rootIn(folder, line, version);
    return signed.roles.root.keyids.map((keyid) => signed.keys[keyid]?.keyval.public);
  };
  const isChain = async (folder: string) => {
    for (const line of lines) {
      const versions = (await readdir(path.join(folder, line))).filter((name) => name.endsWith(".root.json")).toSorted();
      checkChain(await Promise.all(versions.map((name) => readFile(path.join(folder, line, name), "utf8"))));
    }
    return true;
  };
  const listHolds = async (list: string, rootFolder: string, version: number) => {
    const { signed, signatures } = JSON.parse(await readFile(list, "utf8")) as Signed<Json>;
    const { keys, roles } = (await rootIn(rootFolder, "updates", version)).signed;
    const valid = signatures.filter(({ keyid, sig }) => roles.targets.keyids.includes(keyid) && verify("sha256", Buffer.from(canonical(signed)), keys[keyid]?.keyval.public ?? "", Buffer.from(sig, "hex")));
    return new Set(valid.map(({ keyid }) => keyid)).size >= roles.targets.threshold;
  };
  const later = async (slots: Slots, { from = first, codes = made.codes, by = papers, ...options }: { readonly from?: string; readonly codes?: Codes; readonly by?: Papers; readonly newMac?: boolean; readonly newOnline?: boolean; readonly now?: number; readonly say?: string } = {}) => {
    const { say, ...prepared } = options;
    const folder = await sessions.prepare({ from, ...prepared });
    const ran = await runPaper(folder, { slots, papers: by, codes, ...(say === undefined ? {} : { say }) });
    if (ran.exitCode === 0) await sessions.finish(folder);
    return { folder, ran };
  };
  const refused = async (folder: string, answers: Parameters<typeof runPaper>[1]) => {
    const ran = await runPaper(folder, { papers, codes: made.codes, ...answers });
    const signed = (await readdir(folder, { recursive: true })).filter((name) => /\.sig-[23]$/u.test(name));
    return signed.length === 0 ? refusal(ran) : `signed ${signed.join(" ")}`;
  };

  beforeAll(async () => {
    work = await mkdtemp(path.join(tmpdir(), "ownmcp-key-session-"));
    sessions = await keySessions(work);
    first = await sessions.prepare();
    await writeFile(path.join(first, "registry", "readme.sign"), "text");
    made = await runPaper(first, { slots: ["new", "new"], mistype: true });
    ({ papers } = made);
    [two = "", three = ""] = papers;
    await sessions.finish(first);
  }, 120_000);
  afterAll(() => rm(work, { recursive: true, force: true }));

  test("makes two papers and signs both first roots with three keys that the roots do not share", async () => {
    expect({ exitCode: made.exitCode, chain: await isChain(first), again: made.screen.split("This is not what stands on paper 2.").length }).toEqual({ exitCode: 0, chain: true, again: 2 });
    expect(await Promise.all(lines.map(async (line) => (await rootIn(first, line, 1)).signatures.length))).toEqual([3, 3]);
    expect(new Set((await Promise.all(lines.map((line) => keysIn(first, line, 1)))).flat()).size).toBe(6);
    expect(await Promise.all(lines.map(async (line) => (await keysIn(first, line, 1)).slice(1)))).toEqual(lines.map((line) => [paperKey(line, two), paperKey(line, three)]));
  });

  test("leaves no paper and no private key in a file and on the screen, and only the files of the session", async () => {
    const files = (await readdir(first, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
    const secrets = [two, three].flatMap((paper) => [paper, paper.replaceAll(" ", "").slice(0, 32), ...lines.map((line) => scalarOf(line, paper))]);
    const texts = await Promise.all(files.map((file) => readFile(file, "latin1")));
    expect(files.filter((_, index) => secrets.some((secret) => texts[index]?.includes(secret)) || (!files[index]?.endsWith("paper.sh") && texts[index]?.includes("PRIVATE")))).toEqual([]);
    expect((await readdir(path.join(first, "signed"), { recursive: true })).filter((name) => !name.endsWith(".sig-1")).toSorted()).toEqual([
      "registry",
      "registry/1.root.body",
      "registry/1.root.body.sig-2",
      "registry/1.root.body.sig-3",
      "updates",
      ...["1.root.body", "targets.body"].flatMap((name) => ["", ".sig-2", ".sig-3"].map((end) => `updates/${name}${end}`)),
    ]);
    expect((await readdir(first)).toSorted()).toEqual(["order", "paper.sh", "registry", "signed", "updates"]);
    expect((await readdir(path.join(first, "registry"))).filter((name) => name.startsWith("readme"))).toEqual(["readme.sign"]);
    expect(await Promise.all(files.filter((file) => file.includes("/signed/")).map(async (file) => (await stat(file)).mode & 0o044))).toEqual(Array(files.filter((file) => file.includes("/signed/")).length).fill(0o044));
    const parts = made.screen.split(wiped);
    expect(parts.filter((part) => grouped.test(part)).every((part) => part.endsWith("Press Enter when it is on the paper. "))).toBe(true);
    expect(parts.filter((part) => part.startsWith("This is not what stands on paper 2.")).length).toBe(1);
    const table = parts.find((part) => part.includes("Type yes to sign: ")) ?? "";
    const shown = table.slice(0, table.indexOf("The code of")).split("\n");
    expect({ starts: table.startsWith("registry: root 1, the first one, good until "), short: shown.length < 24 && shown.every((line) => line.length <= 80), asked: made.screen.split("Type paper ").length }).toEqual({ starts: true, short: true, asked: 4 });
  });

  test("names in the list of the updates the key of the updater and the key for the releases", async () => {
    const updater = await readFile(path.join(first, "updates", "minisign.pub"));
    const { signed } = await rootIn(first, "updates", 1);
    const list = JSON.parse(await readFile(path.join(first, "updates", "1.targets.json"), "utf8")) as Signed<Json>;
    const key = keyObject(createPublicKey(await readFile(path.join(first, "updates", "releases.pem"), "utf8")));
    const keyid = sha256(canonical(key));
    expect(list.signed).toEqual({
      _type: "targets",
      spec_version: "1.0.0",
      version: 1,
      expires: signed.expires,
      delegations: { keys: { [keyid]: key }, roles: [{ name: "releases", keyids: [keyid], threshold: 1, paths: ["releases/*"], terminating: true }] },
      targets: { "updater/minisign.pub": { length: updater.length, hashes: { sha256: sha256(updater) }, custom: { keyId: Buffer.from(updater.toString().split("\n")[1] ?? "", "base64").subarray(2, 10).reverse().toString("hex").toUpperCase() } } },
    });
    expect({ roles: signed.roles.targets, held: await listHolds(path.join(first, "updates", "1.targets.json"), first, 1) }).toEqual({ roles: signed.roles.root, held: true });
  });

  test("makes a code from the root and the list, and another one in each session", async () => {
    const renewed = await later(["typed", "absent"]);
    const expected = async (folder: string, { codes }: Paper, line: Line, version: number) => {
      const nonce = (codes[line] ?? "").replaceAll(" ", "").slice(0, 8);
      const at = (name: string) => readFile(path.join(folder, "signed", line, name), "utf8");
      return `${nonce}${sha256(`ownmcp code ${nonce}\n${await at(`${version}.root.body`)}\n${line === "updates" ? await at("targets.body") : ""}`).slice(0, 20)}`;
    };
    for (const line of lines) expect([made.codes[line], renewed.ran.codes[line]].map((code) => code?.replaceAll(" ", ""))).toEqual([await expected(first, made, line, 1), await expected(renewed.folder, renewed.ran, line, 2)]);
    expect(new Set([...Object.values(made.codes), ...Object.values(renewed.ran.codes)].map((code) => code.slice(0, 9))).size).toBe(4);
  });

  test("renews both roots with the Mac and either paper, and names nothing as new", async () => {
    const renewed = await later(["typed", "absent"], { now: Date.parse("2027-03-31T10:00:00Z") });
    const again = await later(["absent", "typed"], { from: renewed.folder, codes: renewed.ran.codes });
    expect([renewed, again].map(({ ran }) => [ran.exitCode, statesIn(ran, "NEW")])).toEqual([
      [0, []],
      [0, []],
    ]);
    expect([await isChain(renewed.folder), await isChain(again.folder)]).toEqual([true, true]);
    for (const line of lines) {
      expect(renewed.ran.screen).toContain(`${line}: root 2, follows root 1, good until 2029-03-28\n`);
      expect(again.ran.screen).toContain(`Type the code of ${line} root 2 from the sheet`);
      expect(again.ran.screen).toContain(`${line}: root 3, follows root 2, good until `);
    }
  });

  test("replaces a lost Mac with both papers, and names the new Mac alone", async () => {
    const { folder, ran } = await later(["typed", "typed"], { newMac: true });
    expect({ exitCode: ran.exitCode, states: statesIn(ran, "NEW"), chain: await isChain(folder) }).toEqual({ exitCode: 0, states: ["the Mac", "the Mac"], chain: true });
  });

  test("replaces a lost paper with the Mac and the other paper, and the list of before still holds", async () => {
    const { folder, ran } = await later(["typed", "new"]);
    expect({ exitCode: ran.exitCode, states: statesIn(ran, "NEW"), chain: await isChain(folder) }).toEqual({ exitCode: 0, states: ["paper 3", "paper 3"], chain: true });
    for (const line of lines) expect((await keysIn(folder, line, 2)).slice(1)).toEqual([paperKey(line, two), paperKey(line, ran.papers[1] ?? "")]);
    expect([await listHolds(path.join(first, "updates", "1.targets.json"), folder, 2), await listHolds(path.join(folder, "updates", "2.targets.json"), folder, 2)]).toEqual([true, true]);
    expect([ran.screen.includes("Keep the old one until this root is public."), ran.screen.includes("Tear up")]).toEqual([true, false]);
    const next = await later(["absent", "typed"], { from: folder, codes: ran.codes, by: ran.papers });
    expect(next.ran.exitCode).toBe(0);
  });

  test("names each new online key once, and in the next session none", async () => {
    const changed = await later(["typed", "absent"], { newOnline: true });
    const next = await later(["absent", "typed"], { from: changed.folder, codes: changed.ran.codes });
    const roles = ["targets", "snapshot", "timestamp"].map((role) => `online key ${role}`);
    expect([statesIn(changed.ran, "NEW"), statesIn(next.ran, "NEW"), await isChain(next.folder)]).toEqual([[...roles, ...roles.slice(1), "online key releases", "key of the updater"], [], true]);
  });

  test("goes on without the sheet, with the Mac and one paper, and believes nothing of the root before", async () => {
    const folder = await sessions.prepare({ from: first });
    const ran = await runPaper(folder, { slots: ["new", "typed"], papers: [undefined, three], codes: { registry: "", updates: "" } });
    await sessions.finish(folder);
    expect({ exitCode: ran.exitCode, stays: statesIn(ran, "stays"), chain: await isChain(folder) }).toEqual({ exitCode: 0, stays: [], chain: true });
    const other = await sessions.prepare({ from: first });
    const body = path.join(other, "registry", "1.root.body");
    await writeFile(body, (await readFile(body, "utf8")).replace(paperKey("registry", three), offlineKey().pem));
    const both = await runPaper(other, { slots: ["typed", "typed"], papers, codes: { registry: "", updates: "" } });
    await sessions.finish(other);
    expect([both.exitCode, (await keysIn(other, "registry", 2))[2]]).toEqual([0, paperKey("registry", three)]);
    expect(await refused(await sessions.prepare({ from: first }), { slots: ["typed", "absent"], codes: { registry: "", updates: "" } })).toBe("Without the sheet root 2 of registry needs both papers.");
  });

  test("asks again for a code that was typed wrong, and refuses each root that the sheet does not name", async () => {
    const wrong = await runPaper(await sessions.prepare({ from: first }), { slots: ["typed", "absent"], papers, codes: made.codes, mistype: true });
    expect([wrong.exitCode, wrong.screen.split("This code does not fit the folder.").length]).toEqual([0, 2]);
    const renewed = await later(["typed", "absent"]);
    const dropped = await later(["typed", "absent"], { newOnline: true });
    const notOnSheet = (version: number, line: Line) => `Root ${version} of ${line} in the folder is not the one on the sheet.`;
    const slots: Slots = ["typed", "absent"];
    const changed = async (from: string, change: (folder: string) => Promise<unknown>) => {
      const folder = await sessions.prepare({ from });
      await change(folder);
      return folder;
    };
    const cases = [
      [await changed(first, async (folder) => writeFile(path.join(folder, "registry", "1.root.body"), (await readFile(path.join(folder, "registry", "1.root.body"), "utf8")).replace(paperKey("registry", three), offlineKey().pem))), made.codes, notOnSheet(1, "registry")],
      [await changed(first, async (folder) => writeFile(path.join(folder, "registry", "2.root.body"), (await readFile(path.join(folder, "registry", "1.root.body"), "utf8")).replace('"version":1}', '"version":2}'))), made.codes, notOnSheet(2, "registry")],
      [await changed(first, (folder) => copyFile(path.join(folder, "registry", "1.root.body"), path.join(folder, "registry", "2.root.body"))), made.codes, "Root 2 of registry cannot be read."],
      [await sessions.prepare({ from: dropped.folder }), made.codes, notOnSheet(2, "registry")],
      [await sessions.prepare({ from: first }), renewed.ran.codes, notOnSheet(1, "registry")],
      [await changed(first, async (folder) => writeFile(path.join(folder, "updates", "targets.before"), (await readFile(path.join(folder, "updates", "targets.before"), "utf8")).replace("releases/*", "*"))), made.codes, notOnSheet(1, "updates")],
      [await changed(renewed.folder, (folder) => copyFile(path.join(first, "signed", "updates", "targets.body"), path.join(folder, "updates", "targets.before"))), renewed.ran.codes, notOnSheet(2, "updates")],
    ] as const;
    expect(await Promise.all(cases.map(([folder, codes]) => refused(folder, { slots, codes })))).toEqual(cases.map(([, , words]) => words));
  });

  test("names a foreign key before it asks, and signs nothing without a yes", async () => {
    const say = "no";
    const shown = async (change: (folder: string) => Promise<unknown>) => {
      const folder = await sessions.prepare({ from: first });
      await change(folder);
      const ran = await runPaper(folder, { slots: ["typed", "absent"], papers, codes: made.codes, say });
      return [refusal(ran), ...statesIn(ran, "NEW")];
    };
    const inOrder = (line: Line, change: (fields: string[]) => string[]) => async (folder: string) => {
      const file = path.join(folder, "order");
      await writeFile(file, (await readFile(file, "utf8")).replace(new RegExp(`^${line} .*$`, "mu"), (text) => change(text.split(" ")).join(" ")));
    };
    const fresh = sha256("another key");
    expect(
      await Promise.all([
        shown((folder) => writeFile(path.join(folder, "registry", "key-1.pem"), offlineKey().pem)),
        shown(inOrder("registry", ([name = "", expires = "", recipes = "", , freshness = ""]) => [name, expires, freshness, freshness, recipes])),
        shown(inOrder("updates", (fields) => fields.with(5, fresh))),
        shown(inOrder("updates", (fields) => fields.with(7, fresh))),
      ]),
    ).toEqual([
      ["Stopped.", "the Mac"],
      ["Stopped.", "online key targets", "online key snapshot", "online key timestamp"],
      ["Stopped.", "online key releases"],
      ["Stopped.", "key of the updater"],
    ]);
    expect(await refused(await sessions.prepare(), { slots: ["typed", "typed"], say: "y" })).toBe("Stopped.");
  });

  test("takes the keys of the papers from the papers alone", async () => {
    const folder = await sessions.prepare({ from: first });
    for (const line of lines) for (const number of [2, 3]) await writeFile(path.join(folder, line, `key-${number}.pem`), offlineKey().pem);
    const ran = await runPaper(folder, { slots: ["typed", "absent"], papers, codes: made.codes });
    await sessions.finish(folder);
    expect([ran.exitCode, statesIn(ran, "NEW"), (await keysIn(folder, "registry", 2))[2]]).toEqual([0, [], paperKey("registry", three)]);
    const foreign = await runPaper(await sessions.prepare(), { slots: ["new", "new"] });
    const mixed = await runPaper(await sessions.prepare(), { slots: ["typed", "typed"], papers, first: three });
    expect([mixed.exitCode, mixed.screen.includes("This is not what stands on paper 2.")]).toEqual([0, true]);
    const other = await runPaper(await sessions.prepare(), { slots: ["new", "new"], first: two });
    expect([other.exitCode, other.screen.includes("This is another paper.")]).toEqual([0, true]);
    expect([
      await refused(await sessions.prepare({ from: first }), { slots: ["typed", "absent"], papers: foreign.papers }),
      await refused(await sessions.prepare({ from: first }), { slots: ["typed", "typed"], papers: [two, foreign.papers[1]] }),
      await refused(await sessions.prepare(), { slots: ["typed", "absent"] }),
      await refused(await sessions.prepare({ from: first }), { slots: ["new", "new"] }),
    ]).toEqual(["Paper 2 belongs to another key.", "Paper 3 belongs to another key.", "The first root of registry needs both papers. The folder holds no earlier root.", "Root 2 of registry needs a paper that exists."]);
  });

  test("refuses a key of the Mac that is no plain P-256 key of its own", async () => {
    const openssl = (args: readonly string[], input = "") => Bun.spawnSync(["openssl", ...args], { stdin: Buffer.from(input), stderr: "ignore" }).stdout.toString();
    const curve = (name: string, ...form: string[]) => openssl(["ec", "-pubout", ...form], openssl(["ecparam", "-name", name, "-genkey", "-noout"]));
    const beside = createPublicKey(offlineKey().pem).export({ format: "der", type: "spki" });
    beside[beside.length - 1] = (beside.at(-1) ?? 0) ^ 1;
    const pems = [
      curve("brainpoolP256r1"),
      curve("prime256v1", "-conv_form", "hybrid"),
      `-----BEGIN PUBLIC KEY-----\n${beside.toString("base64").replace(/.{64}/u, "$&\n")}\n-----END PUBLIC KEY-----\n`,
      generateKeyPairSync("ed25519").publicKey.export({ format: "pem", type: "spki" }).toString(),
      `${offlineKey().pem}the Mac  stays\n`,
    ];
    expect(pems.every((pem) => pem.includes("PUBLIC KEY"))).toBe(true);
    const tried = async (pem: string) => {
      const folder = await sessions.prepare();
      await writeFile(path.join(folder, "registry", "key-1.pem"), pem);
      return refused(folder, { slots: ["typed", "typed"] });
    };
    expect(await Promise.all([...pems, paperKey("registry", two)].map(tried))).toEqual([...pems.map(() => "The key of the Mac for registry is no P-256 key."), "One key stands twice in the two roots."]);
  });

  test("refuses one key in both roots, and an order for one root alone", async () => {
    const tried = async (change: (folder: string) => Promise<unknown>) => {
      const folder = await sessions.prepare({ from: first, newMac: true });
      await change(folder);
      return refused(folder, { slots: ["typed", "typed"] });
    };
    const alone = (line: Line) => async (folder: string) => writeFile(path.join(folder, "order"), `${(await readFile(path.join(folder, "order"), "utf8")).split("\n").find((row) => row.startsWith(line))}\n`);
    expect([
      await tried((folder) => copyFile(path.join(folder, "registry", "key-1.pem"), path.join(folder, "updates", "key-1.pem"))),
      await tried((folder) => writeFile(path.join(folder, "registry", "key-1.pem"), paperKey("updates", two))),
      await tried((folder) => writeFile(path.join(folder, "updates", "key-1.pem"), paperKey("registry", three))),
      await tried(alone("registry")),
      await tried(alone("updates")),
    ]).toEqual([...Array(3).fill("One key stands twice in the two roots."), ...Array(2).fill("The order needs both roots.")]);
  });

  test("refuses an order that is not whole", async () => {
    const whole = await sessions.prepare();
    const order = (await readFile(path.join(whole, "order"), "utf8")).trim().split("\n");
    const used = order[1]?.split(" ")[3] ?? "";
    const timestamp = order[1]?.split(" ")[4] ?? "";
    const cases: readonly (readonly [Line, number, string, string])[] = [
      ["registry", 1, "2028-12-27T00:00:00Z\u001b[2K", "The order for registry is not whole."],
      ["registry", 1, "2028-12-27", "The order for registry is not whole."],
      ["registry", 1, "2028-02-31T00:00:00Z", "The order for registry is not whole."],
      ["registry", 2, "offline", "The order for registry has a wrong targets key."],
      ["registry", 3, used.slice(1), "The order for registry is not whole."],
      ["registry", 4, used.slice(1), "The order for registry is not whole."],
      ["registry", 5, used, "The order for registry has a wrong targets key."],
      ["updates", 2, used, "The order for updates has a wrong list of targets."],
      ["updates", 5, used.slice(1), "The order for updates has a wrong list of targets."],
      ["updates", 5, used, "The key for the releases has another task already."],
      ["updates", 5, timestamp, "The key for the releases has another task already."],
      ["updates", 6, '1,"x":1', "The order for updates has a wrong list of targets."],
      ["updates", 7, used.slice(1), "The order for updates has a wrong list of targets."],
      ["updates", 8, '0123456789ABCDEF"},"x":{"y":"', "The order for updates has a wrong list of targets."],
      ["updates", 9, "x", "The order for updates is not whole."],
      ["updates", 0, "other", "The order names an unknown root."],
      ["updates", 0, "registry", "The order names an unknown root."],
    ];
    const tried = async ([line, at, value]: (typeof cases)[number]) => {
      const folder = await sessions.prepare();
      const text = order.map((row, index) => (lines[index] === line ? Object.assign(row.split(" "), { [at]: value }).join(" ") : row));
      await writeFile(path.join(folder, "order"), `${text.join("\n")}\n`);
      return refused(folder, { slots: ["typed", "typed"] });
    };
    const seen: (string | undefined)[] = [];
    for (let at = 0; at < cases.length; at += 4) seen.push(...(await Promise.all(cases.slice(at, at + 4).map(tried))));
    expect(seen).toEqual(cases.map(([, , , words]) => words));
  });

  test("keeps the number and the date of each root apart", async () => {
    const renewed = await later(["typed", "absent"]);
    const folder = await sessions.prepare({ from: renewed.folder });
    await rm(path.join(folder, "updates", "2.root.body"));
    await copyFile(path.join(first, "signed", "updates", "targets.body"), path.join(folder, "updates", "targets.before"));
    const order = await readFile(path.join(folder, "order"), "utf8");
    await writeFile(path.join(folder, "order"), order.replace(/^updates \S+/mu, "updates 2031-01-02T00:00:00Z").trimEnd());
    const ran = await runPaper(folder, { slots: ["typed", "absent"], papers, codes: { registry: renewed.ran.codes.registry ?? "", updates: made.codes.updates ?? "" } });
    const body = async (name: string) => {
      const { version, expires } = JSON.parse((await readFile(path.join(folder, "signed", name), "utf8")).replaceAll("\n", "\\n")) as RootBody;
      return `${version} ${expires}`;
    };
    expect([ran.exitCode, await body("registry/3.root.body"), await body("updates/2.root.body"), await body("updates/targets.body")]).toEqual([0, `3 ${order.split(" ")[1]}`, "2 2031-01-02T00:00:00Z", "2 2031-01-02T00:00:00Z"]);
  });

  test("says which new paper is void when it stops, also after Ctrl-C", async () => {
    const stop = async (answers: Omit<Parameters<typeof runPaper>[1], "slots">) => (await runPaper(await sessions.prepare({ from: first }), { slots: ["typed", "new"], papers, codes: made.codes, ...answers })).screen;
    const atFirst = await runPaper(await sessions.prepare(), { slots: ["new", "new"], say: "no" });
    expect([await stop({ say: "no" }), await stop({ interrupt: true }), atFirst.screen].map((screen) => /^Tear up the new paper of today: 3$/mu.test(screen))).toEqual([true, true, false]);
    expect(atFirst.screen).not.toContain("Tear up");
  });

  test("shows no paper on a system without a working openssl, and stops at a signature that does not fit", async () => {
    const text = await readFile(path.join(import.meta.dir, "paper.sh"), "utf8");
    const variant = async (name: string, from: string, to: string) => {
      const script = path.join(work, `${name}.sh`);
      await writeFile(script, text.replaceAll(from, to));
      return script;
    };
    const slots: Slots = ["new", "new"];
    expect([
      await refused(await sessions.prepare(), { slots, script: await variant("absent", "usr/bin/openssl", "usr/bin/no-openssl") }),
      await refused(await sessions.prepare(), { slots, script: await variant("broken", '"$tool" "$@"', "false") }),
    ]).toEqual(["No openssl from Apple was found. No paper was made.", "This system lacks a tool that the papers need. No paper was made."]);
    const junk = await variant("junk", 'openssl() { OPENSSL_CONF=/dev/null "$tool" "$@"; }', 'openssl() { case "$*" in *"-sign "*/signed/*) printf junk > "$6" ;; *) OPENSSL_CONF=/dev/null "$tool" "$@" ;; esac; }');
    const ran = await runPaper(await sessions.prepare(), { slots: ["typed", "typed"], papers, script: junk });
    expect([ran.exitCode, ran.screen.includes("Paper 2 did not sign for registry.")]).toEqual([1, true]);
    const linked = await sessions.prepare();
    await symlink(path.join(linked, "updates"), path.join(linked, "signed"));
    expect(await refused(linked, { slots: ["typed", "typed"] })).toBe("This folder was used before. Take a fresh one.");
  });

  test("draws each character of a paper by chance", async () => {
    const folders = await Promise.all(Array.from({ length: 8 }, () => sessions.prepare()));
    const drawn = (await Promise.all(folders.map((folder) => runPaper(folder, { slots: ["new", "new"], say: "no" })))).flatMap((ran) => ran.papers.map((paper = "") => paper.replaceAll(" ", "")));
    expect(Array.from({ length: 32 }, (_, at) => new Set(drawn.map((paper) => paper[at])).size > 3)).toEqual(Array(32).fill(true));
  });

  test("ends only with the signature of the Mac that the root names", async () => {
    const signed = async () => {
      const folder = await sessions.prepare({ from: first });
      await runPaper(folder, { slots: ["typed", "typed"], papers, codes: made.codes });
      return folder;
    };
    const attempt = (work: Promise<unknown>) => work.then(() => "", (error: unknown) => (error instanceof Error ? error.message : ""));
    const foreign = await sessions.prepare();
    await writeFile(path.join(foreign, "registry", "key-1.pem"), offlineKey().pem);
    await runPaper(foreign, { slots: ["typed", "typed"], papers });
    expect(await attempt(sessions.finish(foreign))).toBe(`Root 1 of registry names a key of the Mac that is not in ${sessions.keys}. Throw both roots away.`);
    const lazy = await keySessions(work, { ...softEnclave, sign: async (_, __, signature) => writeFile(signature, "none") });
    expect(await attempt(lazy.finish(await signed()))).toBe("The Mac did not sign 2.root.body of registry.");
    const changed = await signed();
    const body = path.join(changed, "signed", "registry", "2.root.body");
    await writeFile(body, (await readFile(body, "utf8")).replace(/"expires":"\d{4}/u, '"expires":"2099'));
    expect(await attempt(sessions.finish(changed))).toBe("1 keys signed 2.root.body of registry, and it needs 2.");
    const weak = await signed();
    const weakened = path.join(weak, "signed", "registry", "2.root.body");
    await writeFile(weakened, (await readFile(weakened, "utf8")).replace(/(?<="root":\{"keyids":\[[^\]]*\],"threshold":)2/u, "1"));
    expect(await attempt(sessions.finish(weak))).toBe("The root 2 does not need two of three keys.");
    expect(await readdir(path.join(weak, "registry"))).not.toContain("2.root.body.sig-1");
    const spaced = await signed();
    const loose = path.join(spaced, "signed", "registry", "2.root.body");
    await writeFile(loose, `${await readFile(loose, "utf8")} `);
    expect(await attempt(sessions.finish(spaced))).toBe(`${loose} is not in the form that the app accepts.`);
    const list = await signed();
    await writeFile(path.join(list, "signed", "updates", "targets.body"), await readFile(path.join(first, "signed", "updates", "targets.body")));
    expect(await attempt(sessions.finish(list))).toBe("1 keys signed targets.body of updates, and it needs 2.");
    expect(await readdir(path.join(list, "registry"))).not.toContain("2.root.json");
    expect(await attempt(sessions.finish(await sessions.prepare()))).toContain("has nothing that a paper signed.");
  });

  test("ends without a touch when one key stands in both roots", async () => {
    const session = async (change: (folder: string) => Promise<unknown> = () => Promise.resolve()) => {
      const folder = await sessions.prepare();
      await change(folder);
      await runPaper(folder, { slots: ["typed", "typed"], papers });
      return folder;
    };
    const touches: string[] = [];
    const ended = (folder: string) => end({ folder, keys: sessions.keys, enclave: { ...softEnclave, sign: (key, body, signature) => (touches.push(body), softEnclave.sign(key, body, signature)) } }).then(() => "", (error: Error) => error.message);
    const swapped = await session();
    const takesUpdatesOf = async (from: string, folder: string) => {
      for (const name of ["1.root.body", "1.root.body.sig-2", "1.root.body.sig-3"]) await copyFile(path.join(from, "signed", "updates", name), path.join(folder, "signed", "registry", name));
    };
    await takesUpdatesOf(swapped, swapped);
    const dropped = await session();
    const papersShared = await session();
    await takesUpdatesOf(dropped, papersShared);
    const mixed = await session((folder) => copyFile(path.join(dropped, "registry", "key-1.pem"), path.join(folder, "updates", "key-1.pem")));
    await rm(path.join(mixed, "signed", "registry"), { recursive: true });
    await cp(path.join(dropped, "signed", "registry"), path.join(mixed, "signed", "registry"), { recursive: true });
    const refused = "One key stands in both roots. Throw both roots away.";
    expect([await ended(swapped), await ended(papersShared), await ended(mixed), touches]).toEqual([refused, refused, refused, []]);
  });

  test("starts only with the public keys of the updates, and before it makes any key", async () => {
    const folder = path.join(work, "bare");
    for (const line of lines) await mkdir(path.join(folder, line), { recursive: true });
    const keys = path.join(work, "unused");
    const own = await keySessions(work);
    expect(await start({ folder, keys, enclave: softEnclave, gh: own.gh }).then(() => "", (error: Error) => error.message)).toBe(`${path.join(folder, "updates", "snapshot.pem")} is missing.`);
    expect(await stat(keys).then(() => true, () => false)).toBe(false);
    const started = async (change: (folder: string) => Promise<unknown>, options: Partial<Parameters<typeof start>[0]> = {}) => {
      const other = await mkdtemp(path.join(work, "started-"));
      for (const line of lines) await mkdir(path.join(other, line));
      for (const role of ["snapshot", "timestamp", "releases"]) await writeFile(path.join(other, "updates", `${role}.pem`), onlineKey().pem);
      await copyFile(path.join(first, "updates", "minisign.pub"), path.join(other, "updates", "minisign.pub"));
      await change(other);
      return start({ folder: other, keys, enclave: softEnclave, gh: own.gh, ...options }).then(() => "", (error: Error) => error.message.replace(other, "<folder>"));
    };
    const half = path.join(work, "half");
    await mkdir(half);
    for (const name of await readdir(sessions.keys)) if (name.startsWith("registry-")) await copyFile(path.join(sessions.keys, name), path.join(half, name));
    const renewing = async (other: string) => {
      for (const line of lines) await copyFile(path.join(first, line, "1.root.json"), path.join(other, line, "1.root.json"));
      await copyFile(path.join(first, "updates", "1.targets.json"), path.join(other, "updates", "1.targets.json"));
    };
    expect([
      await started((other) => writeFile(path.join(other, "updates", "releases.pem"), offlineKey().pem)),
      await started((other) => writeFile(path.join(other, "updates", "minisign.pub"), "untrusted comment\nRWQ=\n")),
      await started((other) => rm(path.join(other, "registry"), { recursive: true })),
      await started((other) => writeFile(path.join(other, "order"), "")),
      await started(async (other) => {
        await renewing(other);
        const { signed, signatures } = await rootIn(first, "registry", 1);
        await writeFile(path.join(other, "registry", "1.root.json"), `${JSON.stringify({ signed, signatures: signatures.slice(0, 1) }, null, 2)}\n`);
      }),
      await started(renewing),
      await started(renewing, { keys: half }),
      await started(renewing, { newMac: true }),
    ]).toEqual([
      "<folder>/updates/releases.pem is no Ed25519 key.",
      "<folder>/updates/minisign.pub is no public key of Minisign.",
      "<folder> has no folder registry.",
      "<folder> was used before. Take a fresh one.",
      "1 of its own keys signed the root 1, and it needs 2.",
      `The key of the Mac in root 1 of registry is not in ${keys}. Start with new-mac.`,
      `The key of the Mac in root 1 of updates is not in ${half}. Start with new-mac.`,
      "",
    ]);
    expect((await stat(keys)).mode & 0o777).toBe(0o700);
  });

  test("ends in a folder whose signed files belong to another user, as after macOS Recovery", async () => {
    const folder = await sessions.prepare({ from: first });
    await runPaper(folder, { slots: ["typed", "absent"], papers, codes: made.codes });
    const places = ["signed", "signed/registry", "signed/updates"].map((name) => path.join(folder, name));
    for (const place of places) await chmod(place, 0o555);
    await sessions.finish(folder);
    for (const place of places) await chmod(place, 0o755);
    expect(await isChain(folder)).toBe(true);
  });

  test("hands the options of the command on, and takes no other", async () => {
    const tools = path.join(work, "tools");
    await mkdir(tools);
    const tool = `#!/bin/sh\n[ "$1" = create ] && openssl ecparam -name prime256v1 -genkey -noout -out "$2" 2>/dev/null && openssl ec -in "$2" -pubout -out "$3" 2>/dev/null\n`;
    await writeFile(path.join(tools, "swiftc"), `#!/bin/sh\nfor last; do :; done\ncat > "$last" <<'END'\n${tool}END\nchmod +x "$last"\n`, { mode: 0o755 });
    await writeFile(path.join(tools, "gh"), "#!/bin/sh\ncat > /dev/null\n", { mode: 0o755 });
    const command = async (...options: readonly string[]) => {
      const folder = await mkdtemp(path.join(work, "command-"));
      for (const line of lines) await cp(path.join(first, line), path.join(folder, line), { recursive: true, filter: (file) => !path.basename(file).includes(".") || /\d\.(root|targets)\.json$/u.test(file) });
      const keys = path.join(folder, "keys");
      await cp(sessions.keys, keys, { recursive: true });
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "ceremony.ts"), "start", folder, keys, ...options], { env: { ...process.env, PATH: `${tools}:${process.env["PATH"]}` }, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      const code = await child.exited;
      const has = async (name: string) => (await readdir(path.join(folder, "registry"))).includes(name);
      const mac = (await has("key-1.pem")) ? (await readFile(path.join(folder, "registry", "key-1.pem"), "utf8")) !== (await keysIn(first, "registry", 1))[0] : false;
      return { code, mac, online: await has("recipes.pem") };
    };
    expect(await Promise.all([command(), command("new-mac"), command("new-online"), command("new-online", "new-mac"), command("new-paper")])).toEqual([
      { code: 0, mac: false, online: false },
      { code: 0, mac: true, online: false },
      { code: 0, mac: false, online: true },
      { code: 0, mac: true, online: true },
      { code: 2, mac: false, online: false },
    ]);
  });

  test("hands the private online keys to GitHub on standard input alone", async () => {
    const own = await keySessions(path.join(work, "github"));
    const folder = await own.prepare();
    const [recipes, approved, daily] = await Promise.all(["REGISTRY_RECIPES_KEY-registry-publish", "REGISTRY_FRESHNESS_KEY-registry-publish", "REGISTRY_FRESHNESS_KEY-registry-refresh"].map(own.secret));
    const publicIn = async (name: string) => canonical(keyObject(createPublicKey(await readFile(path.join(folder, "registry", name), "utf8"))));
    expect([recipes, approved, daily].map((signer) => canonical(signer?.key ?? null))).toEqual([await publicIn("recipes.pem"), await publicIn("freshness.pem"), await publicIn("freshness.pem")]);
    expect((await readFile(path.join(own.secrets, "calls"), "utf8")).trim().split("\n")).toEqual([
      "secret set REGISTRY_RECIPES_KEY --env registry-publish --repo ownmcp-integrations/registry",
      "secret set REGISTRY_FRESHNESS_KEY --env registry-publish --repo ownmcp-integrations/registry",
      "secret set REGISTRY_FRESHNESS_KEY --env registry-refresh --repo ownmcp-integrations/registry",
    ]);
    const files = (await readdir(folder, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile() && entry.name !== "paper.sh");
    expect((await Promise.all(files.map((entry) => readFile(path.join(entry.parentPath, entry.name), "utf8")))).filter((text) => text.includes("PRIVATE"))).toEqual([]);
  });

  test("stops before the session when GitHub does not take an online key", async () => {
    const folder = path.join(work, "refused");
    for (const line of lines) await mkdir(path.join(folder, line), { recursive: true });
    for (const name of ["snapshot.pem", "timestamp.pem", "releases.pem", "minisign.pub"]) await copyFile(path.join(first, "updates", name), path.join(folder, "updates", name));
    const refusedKey = await start({ folder, keys: path.join(work, "refused keys"), enclave: softEnclave, gh: "false" }).then(() => "", (error: Error) => error.message);
    expect(refusedKey).toBe("GitHub did not take REGISTRY_RECIPES_KEY for registry-publish. Start again with a fresh folder, which makes new keys.");
    expect((await readdir(folder)).toSorted()).toEqual(["registry", "updates"]);
  });

  test.skipIf(process.platform !== "darwin")(
    "signs both roots with a key inside the Secure Enclave",
    async () => {
      const own = await keySessions(path.join(work, "enclave"), await secureEnclave(path.join(work, "enclave", "tool"), "-D", "OPEN_KEYS"));
      const folder = await own.prepare();
      const ran = await runPaper(folder, { slots: ["new", "new"] });
      await own.finish(folder);
      expect([ran.exitCode, await isChain(folder)]).toEqual([0, true]);
    },
    180_000,
  );
});
