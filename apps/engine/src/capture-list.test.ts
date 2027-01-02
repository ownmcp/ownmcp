import { afterEach, describe, expect, test } from "bun:test";
import { CaptureListing, type RecordingEnd } from "@ownmcp.dev/contracts/recording";
import type { RedactedText } from "@ownmcp.dev/core/redact";
import type { RecordingEnding, RecordingStep } from "@ownmcp.dev/mirror/capture";
import { unavailable } from "@ownmcp.dev/mirror/credential";
import { mirrorClass } from "@ownmcp.dev/mirror/erase";
import type { CaptureOwner } from "@ownmcp.dev/mirror/fence";
import { DateTime, Effect, Schema } from "effect";
import { scratch } from "../test/harness.ts";
import { fileCredentials } from "../test/mirror-start.ts";
import { actionOver, callAction, fixtureSite } from "../test/platform-engine.ts";
import { answerOf, assistantAt, closeAll, decodeAttempts, startedAt } from "../test/registered-accounts.ts";
import { connect, type Engine, engineAt, recordingKeysIn, recordingsIn, type Seams } from "../test/saved-accounts.ts";
import { browserClass } from "./account-erasers.ts";
import { deleteCaptures, listCaptures } from "./capture-actions.ts";
import { actingAs, owner, Principal } from "./profiles.ts";

const engines: Array<Engine> = [];

afterEach(async () => {
  for (const engine of engines.splice(0).reverse()) await engine.close();
  await closeAll();
});

const started = async (root: string, seams?: Seams) => {
  const engine = await engineAt(root, seams);
  engines.push(engine);
  await engine.run(engine.stores.ensure);
  return engine;
};

const lockedLater = (root: string) => {
  const credentials = fileCredentials(root);
  const state = { locked: false };
  const service: typeof credentials = { ...credentials, lookup: (ref) => Effect.suspend(() => (state.locked && ref.purpose === "capture" ? Effect.succeed(unavailable("DefaultLocked")) : credentials.lookup(ref))) };
  return { state, service };
};

const ownedBy = (account: string): CaptureOwner => ({ _tag: "Account", account });

const shop: CaptureOwner = { _tag: "Site", site: "shop.example", profile: "desk" };

const clean = (text: string) => text as RedactedText;

const clicked = (target: string): RecordingStep => ({ action: "click", target: clean(target), step: clean(`click "${target}" at https://shop.example/private`), answer: clean("delivered") });

const records = async (engine: Engine, held: CaptureOwner, id: string, { profile = "desk", step, ending }: { readonly profile?: string; readonly step?: RecordingStep; readonly ending?: RecordingEnding } = {}) => {
  const captures = await engine.captures();
  await engine.run(captures.begin(held, { id, profile, website: "shop.example", tasks: [`Task ${id}`, "Another task"] }));
  if (step !== undefined) await engine.run(captures.step(held, id, step));
  if (ending !== undefined) await engine.run(captures.end(held, id, ending));
  await Bun.sleep(2);
};

const listed = (engine: Engine, request: Parameters<typeof listCaptures>[0] = {}) => engine.run(Effect.provideService(listCaptures(request), Principal, owner));

const idsIn = ({ recordings }: { readonly recordings: ReadonlyArray<{ readonly id: string }> }) => recordings.map(({ id }) => id);

const ended = (end: RecordingEnd) => (end.state === "open" ? end : { ...end, ended: DateTime.isUtc(end.ended) });

describe("capture list", () => {
  test("shows the owner each recording with its end, its assistant and the name of its last element, and no address", async () => {
    const root = scratch("capture-listed");
    const seeded = await started(root);
    const account = await connect(root, seeded, "alice");
    await records(seeded, ownedBy(account), "done", { step: clicked("Download invoice"), ending: { state: "done" } });
    await records(seeded, ownedBy(account), "given-up", { profile: "local-user/desktop", ending: { state: "notDone", reason: clean("The page has no invoice.") } });
    await records(seeded, shop, "paused", { ending: { state: "interrupted", cause: "accountPaused", reason: clean("The account was paused.") } });
    await seeded.close();
    const { target } = await startedAt(root, () => Effect.succeed(fixtureSite().executor));
    const { outcome } = await assistantAt(target);
    const answer = await callAction(target, "capture list", {});
    const both = await answerOf(actionOver(target, "capture list", { account, site: "shop.example" }));
    const { recordings, cursor, unread } = Schema.decodeUnknownSync(Schema.toType(CaptureListing))(answer);
    expect({ seen: recordings.map(({ id, owner: of, website, assistant, tasks, end, last, lines }) => ({ id, of, website, assistant, tasks, end: ended(end), last: last === undefined ? undefined : [last.action, last.name], lines })), cursor, unread, told: JSON.stringify(Schema.encodeUnknownSync(CaptureListing)(answer)).includes("private"), assistant: await outcome("ownmcp_capture_list", {}), both }).toEqual({
      seen: [
        { id: "paused", of: { site: "shop.example" }, website: "shop.example", assistant: { entry: "stdio", profile: "desk" }, tasks: ["Task paused", "Another task"], end: { state: "interrupted", cause: "accountPaused", ended: true }, last: undefined, lines: 0 },
        { id: "given-up", of: { account }, website: "shop.example", assistant: { entry: "desktop" }, tasks: ["Task given-up", "Another task"], end: { state: "notDone", reason: "The page has no invoice.", ended: true }, last: undefined, lines: 0 },
        { id: "done", of: { account }, website: "shop.example", assistant: { entry: "stdio", profile: "desk" }, tasks: ["Task done", "Another task"], end: { state: "done", ended: true }, last: ["click", "Download invoice"], lines: 0 },
      ],
      cursor: null,
      unread: [],
      told: false,
      assistant: -32602,
      both: ["InputInvalid", ["/site"]],
    });
  });

  test("puts the running ones first, then the newest, and its pages hold each recording once, also when one ends between two pages", async () => {
    const root = scratch("capture-pages");
    const engine = await started(root);
    const account = await connect(root, engine, "alice");
    await records(engine, ownedBy(account), "running-old");
    await records(engine, shop, "ended-old", { ending: { state: "done" } });
    await records(engine, ownedBy(account), "ended-new", { ending: { state: "done" } });
    await records(engine, shop, "running-new");
    const whole = await listed(engine);
    const first = await listed(engine, { limit: 1 });
    await engine.run((await engine.captures()).end(ownedBy(account), "running-old", { state: "done" }));
    const second = await listed(engine, { limit: 2, cursor: first.cursor ?? "" });
    const third = await listed(engine, { limit: 2, cursor: second.cursor ?? "" });
    const wrong = await listed(engine, { cursor: "from-another-list" }).catch(({ _tag, paths }: { readonly _tag: string; readonly paths: unknown }) => [_tag, paths]);
    expect({ whole: idsIn(whole), pages: [first, second, third].map(idsIn), end: third.cursor, wrong }).toEqual({
      whole: ["running-new", "running-old", "ended-new", "ended-old"],
      pages: [["running-new"], ["ended-new", "ended-old"], ["running-old"]],
      end: null,
      wrong: ["InputInvalid", ["/cursor"]],
    });
  });

  test("keeps to one account, to one site as a person writes it, or to one recording", async () => {
    const root = scratch("capture-asked");
    const engine = await started(root);
    const [alice, bob] = [await connect(root, engine, "alice"), await connect(root, engine, "bob")];
    await records(engine, ownedBy(alice), "of-alice");
    await records(engine, ownedBy(bob), "of-bob");
    await records(engine, shop, "of-desk");
    await records(engine, { ...shop, profile: "codex" }, "of-codex");
    await records(engine, { ...shop, site: "books.example" }, "of-books");
    const requests = [{ account: bob }, { site: "https://SHOP.example/cart" }, { recording: "of-alice" }, { recording: "nowhere" }, { account: "nobody" }];
    const answers = [];
    for (const request of requests) answers.push(idsIn(await listed(engine, request)));
    expect(answers).toEqual([["of-bob"], ["of-codex", "of-desk"], ["of-alice"], [], []]);
  });

  test("refuses an assistant, as does the delete", async () => {
    const engine = await started(scratch("capture-refused"));
    await records(engine, shop, "only", { ending: { state: "done" } });
    const refusals = [];
    for (const call of [Effect.asVoid(listCaptures({})), Effect.asVoid(deleteCaptures({ recording: "only" }))]) refusals.push(await engine.run(Effect.provideService(Effect.flip(call), Principal, actingAs("desk"))));
    expect({ refusals: refusals.map(({ _tag }) => _tag), left: idsIn(await listed(engine)) }).toEqual({ refusals: ["GrantDenied", "GrantDenied"], left: ["only"] });
  });

  test.each([
    ["Pay\u202Eyap\u2066", "Pay yap"],
    ["Download\n\tinvoice", "Download invoice"],
    ["x".repeat(81), `${"x".repeat(79)}…`],
    ["🧾".repeat(80), "🧾".repeat(80)],
    ["\u0000\u202E ", undefined],
  ])("shows the name %j as %j and keeps the rest of the list", async (stored, shown) => {
    const engine = await started(scratch("capture-name"));
    await records(engine, shop, "odd", { step: clicked(stored), ending: { state: "done" } });
    await records(engine, shop, "plain", { ending: { state: "done" } });
    const answer = await listed(engine);
    const { recordings } = Schema.encodeSync(CaptureListing)(answer);
    expect(recordings.map(({ id, last }) => [id, last?.name])).toEqual([["plain", undefined], ["odd", shown]]);
  });

  test("names the owner whose recordings a locked keychain keeps closed, beside the recordings of the others", async () => {
    const root = scratch("capture-unread");
    const { state, service } = lockedLater(root);
    const first = await started(root);
    const account = await connect(root, first, "alice");
    await records(first, ownedBy(account), "of-alice", { ending: { state: "done" } });
    await records(first, shop, "of-shop", { ending: { state: "done" } });
    await first.close();
    const next = await started(root, { fixture: { credentials: service } });
    await listed(next, { site: "shop.example" });
    state.locked = true;
    const locked = await listed(next);
    state.locked = false;
    const after = await listed(next);
    expect({ locked: [idsIn(locked), locked.unread], after: [idsIn(after), after.unread] }).toEqual({ locked: [[], [{ owner: { account }, cause: "locked" }, { owner: { site: "shop.example" }, cause: "locked" }]], after: [["of-shop", "of-alice"], []] });
  });
});

describe("capture delete of one recording", () => {
  const deletes = (engine: Engine, recording: string) =>
    engine.run(Effect.provideService(deleteCaptures({ recording }), Principal, owner)).then(
      ({ deletion }) => deletion,
      ({ _tag, paths }: { readonly _tag: string; readonly paths?: unknown }) => [_tag, paths],
    );

  test("takes that one alone, and refuses a running one and an unknown one", async () => {
    const root = scratch("capture-one");
    const engine = await started(root);
    const account = await connect(root, engine, "alice");
    await records(engine, ownedBy(account), "first", { ending: { state: "done" } });
    await records(engine, ownedBy(account), "second", { ending: { state: "done" } });
    await records(engine, shop, "third");
    const answers = { one: await deletes(engine, "first"), again: await deletes(engine, "first"), running: await deletes(engine, "third") };
    expect({ answers, left: idsIn(await listed(engine)) }).toEqual({
      answers: { one: { result: "erased" }, again: ["InputInvalid", ["/recording"]], running: ["InputInvalid", ["/recording"]] },
      left: ["third", "second"],
    });
  });

  test("of a disconnected account without other data leaves the account until the last one is gone", async () => {
    const root = scratch("capture-last");
    const engine = await started(root);
    const account = await connect(root, engine, "alice");
    await records(engine, ownedBy(account), "first", { ending: { state: "done" } });
    await records(engine, ownedBy(account), "second", { ending: { state: "done" } });
    await engine.disconnect(account);
    await engine.erase(account, [mirrorClass, browserClass]);
    const state = async () => (await engine.known()).find((row) => row.account === account)?.held?._tag;
    const states = [await state()];
    for (const id of ["second", "first"]) {
      await deletes(engine, id);
      states.push(await state());
    }
    expect({ states, owners: await engine.captureOwners(), keys: recordingKeysIn(root), files: recordingsIn(root) }).toEqual({ states: ["Disconnected", "Disconnected", "Erased"], owners: [], keys: [], files: [] });
  });

  test("changes nothing while the keychain is locked, and says so", async () => {
    const root = scratch("capture-one-locked");
    const { state, service } = lockedLater(root);
    const first = await started(root);
    await records(first, shop, "only", { ending: { state: "done" } });
    await first.close();
    const next = await started(root, { fixture: { credentials: service } });
    state.locked = true;
    const locked = await deletes(next, "only");
    state.locked = false;
    expect({ locked, left: idsIn(await listed(next)) }).toEqual({ locked: ["StoreLocked", undefined], left: ["only"] });
  });

  test("stands in the activity of the device, and the call names one of account, site and recording", async () => {
    const root = scratch("capture-one-called");
    const seeded = await started(root);
    await records(seeded, shop, "only", { ending: { state: "done" } });
    await seeded.close();
    const { target } = await startedAt(root, () => Effect.succeed(fixtureSite().executor));
    const ask = (input: { readonly site?: string; readonly recording: string }) => answerOf(actionOver(target, "capture delete", input));
    const answers = [await ask({ site: "shop.example", recording: "only" }), await ask({ recording: "only" })];
    const { attempts } = decodeAttempts(await callAction(target, "activity device", {}));
    expect({ answers, attempts: attempts.map(({ outcome, ...attempt }) => ["single" in attempt && attempt.single, outcome]).toReversed() }).toEqual({
      answers: [["InputInvalid", ["/site"]], { deletion: { result: "erased" }, owners: [] }],
      attempts: [[true, { kind: "failed", error: "InputInvalid" }], [true, { kind: "returned", state: "erased" }]],
    });
  });
});
