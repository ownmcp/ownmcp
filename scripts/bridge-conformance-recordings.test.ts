import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Duration, Effect, Schema } from "effect";
import invented from "../fixtures/chat/candidate.ts";
import type { Candidate } from "../fixtures/chat/case.ts";
import { openRecording, type Rules } from "../fixtures/chat/recording.ts";
import { BridgeEvent } from "../packages/bridge-sdk/connect.ts";
import { casesFolder, readSuites, type Suite, suiteReport } from "./bridge-conformance.ts";
import { type Listed, readListing, readRecordings } from "./bridge-conformance-recordings.ts";

const now = Date.parse("2027-01-15T00:00:00Z");

const day = "2027-01-10";

const named = "receipt-for-all-before";

const library = { name: "@invented/library", version: "1.2.3" };

const seen = { fields: { chat: "id", upTo: "id" } } as const;

const rules: Rules = { Receipt: seen, MessageSent: seen };

const secret = "Zyxwv";

let folder = "";

beforeAll(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "ownmcp-conformance-recordings-"));
});

afterAll(() => rm(folder, { recursive: true, force: true }));

const recorded = ({ platform = "LINE", used = library, state = "read", tag = "Receipt", name = named }: { readonly platform?: string; readonly used?: typeof library; readonly state?: string; readonly tag?: "Receipt" | "MessageSent"; readonly name?: string } = {}) => {
  const recorder = openRecording({ platform, library: used, rules, now: () => now });
  const held = recorder.begin(name);
  held.service(tag, { chat: secret, upTo: "m1" });
  held.event(Schema.decodeUnknownSync(BridgeEvent)({ _tag: "PostUpdated", update: { thread: { platform: "line", account: "a", id: secret }, messageId: "m1", upTo: true, state, recipient: secret, timestamp: "2027-01-10T10:00:00.000Z" } }));
  return recorder.text();
};

const sha256Of = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

const listedAs = (text: string, parts: Partial<Listed> = {}): Listed => ({ name: "line-1", sha256: sha256Of(text), day, library, ...parts });

const line = readSuites(casesFolder).find(({ platform }) => platform === "LINE");

const withObservation = (recordings: ReadonlyArray<Listed>, reviewBy = "2027-07-09T00:00:00Z"): Suite => {
  if (line === undefined) throw new Error("LINE has no cases");
  const entries = line.claims.entries
    .filter((entry) => entry.case === named)
    .map((entry) => ({ ...entry, id: "seen", source: { class: "observation" as const, reference: "line-1" }, assertions: entry.assertions.map((assertion) => ({ ...assertion, reviewBy })) }));
  return { ...line, cases: { ...line.cases, cases: line.cases.cases.filter(({ id }) => id === named || id === "second-session-replaces") }, claims: { ...line.claims, entries }, recordings };
};

const bridgeWith = (home: string, used = library): Candidate => ({
  ...invented,
  platforms: ["LINE"],
  behind: "local server",
  bridge: { ...invented.bridge, capabilities: { ...invented.bridge.capabilities, library: { ...used, source: "https://library.example" } } },
  recordings: { folder: home, rules },
});

const homeWith = async (files: Readonly<Record<string, string>>) => {
  const home = await mkdtemp(path.join(folder, "home-"));
  await Promise.all(Object.entries(files).map(([name, text]) => Bun.write(path.join(home, name), text)));
  return home;
};

const reportOf = async (candidate: Candidate, suite: Suite) => {
  const held = candidate.platforms === "all" || candidate.recordings === undefined ? undefined : await Effect.runPromise(readRecordings(candidate.recordings, [suite]));
  const { lines, tally } = await Effect.runPromise(suiteReport(candidate, suite, now, Duration.seconds(10), held));
  return { ...(held === undefined ? { recorded: tally.recorded } : { files: held.problems }), lines: lines.filter((text) => text.includes(", evidence seen: ")) };
};

const failing = (problem: string) => ({ lines: [`FAIL LINE, case ${named}, evidence seen: ${problem}`] });

describe.concurrent("an observation without the file", () => {
  test("counts with a listed recording and a review in 180 days", async () => {
    expect(await reportOf(invented, withObservation([listedAs(recorded())]))).toMatchObject({ recorded: 1, lines: [] });
  });

  test.each<[string, ReadonlyArray<Partial<Listed>>, string | undefined, string]>([
    ["names no listed recording", [], undefined, "an observation names a recording of recordings.json, and line-1 is none"],
    ["names another one", [{ name: "line-2" }], undefined, "an observation names a recording of recordings.json, and line-1 is none"],
    ["is reviewed a second too late", [{}], "2027-07-09T00:00:01Z", "its review is due more than 180 days after its recording of 2027-01-10"],
    ["is of a day to come", [{ day: "2027-01-16" }], undefined, "its recording is of 2027-01-16, which is still to come"],
  ])("fails if it %s", async (_, parts, reviewBy, problem) => {
    expect(await reportOf(invented, withObservation(parts.map((part) => listedAs(recorded(), part)), reviewBy))).toEqual({ recorded: 0, ...failing(problem) });
  });
});

describe.concurrent("an observation in the repository of a bridge", () => {
  test("passes with its file", async () => {
    const text = recorded();
    expect(await reportOf(bridgeWith(await homeWith({ "line-1.json": text })), withObservation([listedAs(text)]))).toEqual({ lines: [], files: [] });
  });

  test("fails without its file and without its folder", async () => {
    const suite = withObservation([listedAs(recorded())]);
    for (const home of [await homeWith({}), path.join(folder, "nowhere")]) expect(await reportOf(bridgeWith(home), suite)).toEqual({ ...failing("the repository of the bridge has no recording line-1"), files: [] });
  });

  test("is not counted for a bridge that names no recordings of its own, and fails nothing", async () => {
    const { recordings: _, ...silent } = bridgeWith("");
    expect(await reportOf(silent, withObservation([listedAs(recorded())]))).toEqual({ recorded: 0, lines: [`not recorded: LINE, case ${named}, evidence seen: the bridge names no recordings of its own`] });
  });

  test("fails with another file", async () => {
    const text = recorded({ state: "delivered" });
    expect(await reportOf(bridgeWith(await homeWith({ "line-1.json": text })), withObservation([listedAs(recorded())]))).toMatchObject(failing(`the recording line-1 has the SHA-256 ${sha256Of(text)}`));
  });

  test.each([
    ["without an event of the case", recorded({ state: "delivered" }), "the recording has no row for step 2"],
    ["without the service step", recorded({ tag: "MessageSent" }), "the recording does not show each Receipt of the service"],
    ["without the case", recorded({ name: "second-session-replaces" }), "the recording line-1 lacks the case"],
  ])("fails with a file %s", async (_, text, problem) => {
    expect(await reportOf(bridgeWith(await homeWith({ "line-1.json": text })), withObservation([listedAs(text)]))).toMatchObject(failing(problem));
  });

  test.each([
    ["a word outside of the closed list", recorded().replace('"timestamp": "text"', `"timestamp": "${secret}"`), `${named}: row 2 holds a word outside of the closed list`],
    ["another platform", recorded({ platform: "WhatsApp" }), "the file is of another platform"],
    ["another library version", recorded({ used: { ...library, version: "1.2.4" } }), "the file is of another library version"],
    ["another form", "{}\n", "the file has another form than a recording"],
  ])("fails with a file of %s, and repeats nothing of it", async (_, text, problem) => {
    const report = await reportOf(bridgeWith(await homeWith({ "line-1.json": text })), withObservation([listedAs(text)]));
    expect(report).toEqual({ ...failing("the recording line-1 fails its own check"), files: [`recording line-1: ${problem}`] });
  });

  test("is not counted once the bridge uses another version of the library", async () => {
    const text = recorded();
    expect(await reportOf(bridgeWith(await homeWith({ "line-1.json": text }), { ...library, version: "1.3.0" }), withObservation([listedAs(text)]))).toMatchObject({
      lines: [`not recorded: LINE, case ${named}, evidence seen: the recording is of @invented/library 1.2.3, and the bridge uses @invented/library 1.3.0`],
    });
  });

  test("refuses each entry of the folder that the list does not name, and repeats no name", async () => {
    const home = await homeWith({ "line-1.json": recorded(), [`${secret}.json`]: recorded(), "line-1.log": secret });
    await mkdir(path.join(home, "line-2.json"));
    const { problems } = await Effect.runPromise(readRecordings({ folder: home, rules }, [withObservation([listedAs(recorded()), listedAs(recorded(), { name: "line-2" })])]));
    expect(problems).toEqual(["entries in the folder of the recordings that recordings.json does not name: 3"]);
  });
});

describe("the list of recordings", () => {
  const listing = async (recordings: ReadonlyArray<object>) => {
    const home = await homeWith({ "recordings.json": JSON.stringify({ format: "ownmcp.recordings", version: 1, recordings }) });
    return readListing(home);
  };

  test("is read for a platform that has one, and empty for another", async () => {
    expect(await listing([listedAs("a")])).toEqual([listedAs("a")]);
    expect(readListing(path.join(folder, "nowhere"))).toEqual([]);
  });

  test.each<[string, ReadonlyArray<object>]>([
    ["a recording twice", [listedAs("a"), listedAs("b")]],
    ["a day that is none", [{ ...listedAs("a"), day: "2027-13-01" }]],
    ["a short hash", [{ ...listedAs("a"), sha256: "ab" }]],
    ["more than it should", [{ ...listedAs("a"), account: secret }]],
  ])("is refused with %s", async (_, recordings) => {
    await expect(listing(recordings)).rejects.toThrow();
  });
});
