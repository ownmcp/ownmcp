import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect, Result } from "effect";
import { newer, older, privateId, testedWith, withGeneration, withReceipt, withRecord, written } from "../../test/bridge/private.ts";
import { scratch } from "../../test/harness.ts";
import { privatePlaces, startablePrivate } from "./private-start.ts";

const marking = (mark: string, text: string) => `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(mark)}, ${JSON.stringify(text)});\nconsole.log((await import("./later.ts")).answer);\n`;

const tested = async () => {
  const installation = scratch("private");
  const mark = path.join(scratch("private-mark"), "mark");
  const filesOf = (text: string) => ({ "bridge.ts": marking(mark, text), "later.ts": `export const answer = ${JSON.stringify(text)};\n`, "node_modules/library/index.js": "export const version = 1;\n" });
  const root = withGeneration(installation, older, filesOf("older"));
  await withReceipt(installation, older);
  withRecord(installation);
  return { installation, mark, root, filesOf };
};

const started = async (installation: string, { build = testedWith, id = privateId } = {}) => {
  const found = await Effect.runPromise(Effect.result(startablePrivate({ installation, build }, id)));
  if (Result.isFailure(found)) return found.failure.reason;
  return Bun.spawnSync([process.execPath, path.join(found.success.root, "bridge.ts")]).stdout.toString().trim();
};

type Place = Awaited<ReturnType<typeof tested>>;

describe("a private bridge", () => {
  test("starts from its record and its receipt, with the class of its record and the tools of its receipt", async () => {
    const { installation, root } = await tested();
    expect(await Effect.runPromise(startablePrivate({ installation, build: testedWith }, privateId))).toEqual({ root, generation: older, authority: "unconfined", tools: { read_notes: "read" } });
    expect(await started(installation)).toBe("older");
  });

  test.each<readonly [string, (place: Place) => unknown, string]>([
    ["it has no record", ({ installation }) => rmSync(privatePlaces(installation, privateId).record), "no record"],
    ["its record is no JSON", ({ installation }) => written(privatePlaces(installation, privateId).record, "{"), "unreadable record"],
    ["its record belongs to another bridge", ({ installation }) => withRecord(installation, { id: "private-other" }), "unreadable record"],
    ["its record asks for a profile of the system", ({ installation }) => withRecord(installation, { authority: "confined" }), "no profile"],
    ["nobody has tested it", ({ installation }) => rmSync(privatePlaces(installation, privateId).receipt(older)), "not tested"],
    ["its receipt is no JSON", ({ installation }) => written(privatePlaces(installation, privateId).receipt(older), "{"), "not tested"],
    ["its receipt is the one of another generation", ({ installation }) => withReceipt(installation, older, { generation: newer }), "not tested"],
    ["it was tested in the other class", ({ installation }) => withReceipt(installation, older, { authority: "confined" }), "not tested"],
    ["one byte of it changed", ({ root }) => writeFileSync(path.join(root, "node_modules/library/index.js"), "export const version = 2;\n"), "other files"],
    ["one byte changed in a file that it reads only during a call", ({ root }) => writeFileSync(path.join(root, "later.ts"), 'export const answer = "other";\n'), "other files"],
    ["it has one more file", ({ root }) => writeFileSync(path.join(root, "node_modules/library/more.js"), ""), "other files"],
    ["a file has another name", ({ root }) => renameSync(path.join(root, "later.ts"), path.join(root, "later2.ts")), "other files"],
    ["a file is gone", ({ root }) => rmSync(path.join(root, "node_modules"), { recursive: true }), "other files"],
    ["its folder is gone", ({ root }) => rmSync(root, { recursive: true }), "unreadable files"],
  ])("runs nothing when %s", async (_, change, reason) => {
    const place = await tested();
    await change(place);
    expect({ reason: await started(place.installation), ran: existsSync(place.mark) }).toEqual({ reason, ran: false });
  });

  test("runs nothing when a folder in it leads elsewhere, or when its own folder does", async () => {
    const [inside, whole] = [await tested(), await tested()];
    const library = path.join(inside.root, "node_modules", "library");
    const elsewhere = path.join(scratch("private-elsewhere"), "library");
    renameSync(library, elsewhere);
    symlinkSync(elsewhere, library, "junction");
    const moved = path.join(scratch("private-elsewhere"), "moved");
    renameSync(whole.root, moved);
    symlinkSync(moved, whole.root, "junction");
    expect({ inside: await started(inside.installation), whole: await started(whole.installation), ran: [inside, whole].some(({ mark }) => existsSync(mark)) }).toEqual({ inside: "unreadable files", whole: "unreadable files", ran: false });
  });

  test("needs a new test after an update of the app, and on another system", async () => {
    const { installation, mark } = await tested();
    const answers = [await started(installation, { build: { ...testedWith, id: "1.0.1" } }), await started(installation, { build: { ...testedWith, target: "darwin-aarch64" } })];
    expect({ answers, ran: existsSync(mark) }).toEqual({ answers: ["tested with another app", "tested with another app"], ran: false });
    await withReceipt(installation, older, { build: { ...testedWith, id: "1.0.1" } });
    expect(await started(installation, { build: { ...testedWith, id: "1.0.1" } })).toBe("older");
  });

  test("goes back to the earlier generation only when that one passes too, and names the reason of the newer one otherwise", async () => {
    const { installation, root, filesOf } = await tested();
    const next = withGeneration(installation, newer, filesOf("newer"));
    withRecord(installation, { selected: newer, previous: older });
    const untested = await started(installation);
    await withReceipt(installation, newer);
    const both = await started(installation);
    writeFileSync(path.join(next, "later.ts"), 'export const answer = "late edit";\n');
    const edited = await started(installation);
    writeFileSync(path.join(root, "later.ts"), 'export const answer = "late edit";\n');
    rmSync(privatePlaces(installation, privateId).receipt(older));
    expect({ untested, both, edited, neither: await started(installation) }).toEqual({ untested: "older", both: "newer", edited: "older", neither: "other files" });
  });

  test("gives a generation the tools that its own test saw, also after the way back", async () => {
    const { installation, filesOf } = await tested();
    const next = withGeneration(installation, newer, filesOf("newer"));
    withRecord(installation, { selected: newer, previous: older });
    await withReceipt(installation, older, { tools: { sync: "write" } });
    await withReceipt(installation, newer, { tools: { sync: "read", list: "read" } });
    const toolsNow = async () => (await Effect.runPromise(startablePrivate({ installation, build: testedWith }, privateId))).tools;
    expect(await toolsNow()).toEqual({ sync: "read", list: "read" });
    writeFileSync(path.join(next, "later.ts"), 'export const answer = "late edit";\n');
    expect(await toolsNow()).toEqual({ sync: "write" });
  });

  test("has an id of its own kind, and no other id leads to a folder", async () => {
    const { installation } = await tested();
    mkdirSync(path.join(installation, "private-bridges", "notes"), { recursive: true });
    written(privatePlaces(installation, "notes").record, JSON.stringify({ format: "ownmcp-private-bridge@1", id: "notes", selected: older, authority: "unconfined" }));
    expect(await Promise.all(["notes", "whatsapp", `../private-bridges/${privateId}`, `${privateId}/../${privateId}`].map((id) => started(installation, { id })))).toEqual(["no record", "no record", "no record", "no record"]);
  });
});
