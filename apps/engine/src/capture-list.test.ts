import { afterEach, describe, expect, test } from "bun:test";
import { CaptureListing } from "@ownmcp.dev/contracts/recording";
import type { RedactedText } from "@ownmcp.dev/core/redact";
import type { RecordingEnding, RecordingStep } from "@ownmcp.dev/mirror/capture";
import { unavailable } from "@ownmcp.dev/mirror/credential";
import type { CaptureOwner } from "@ownmcp.dev/mirror/fence";
import { Effect, Schema } from "effect";
import { scratch } from "../test/harness.ts";
import { fileCredentials } from "../test/mirror-start.ts";
import { actionOver, callAction, fixtureSite } from "../test/platform-engine.ts";
import { answerOf, assistantAt, closeAll, startedAt } from "../test/registered-accounts.ts";
import { connect, type Engine, engineAt, type Seams } from "../test/saved-accounts.ts";
import { listCaptures } from "./capture-actions.ts";
import { owner, Principal } from "./profiles.ts";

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
    const { recordings, cursor, unread } = Schema.decodeUnknownSync(CaptureListing)(answer);
    expect({ seen: recordings.map(({ id, owner: of, website, assistant, tasks, end, last, lines }) => ({ id, of, website, assistant, tasks, end: { ...end, ended: undefined }, last: last === undefined ? undefined : [last.action, last.name], lines })), cursor, unread, told: JSON.stringify(answer).includes("private"), assistant: await outcome("ownmcp_capture_list", {}), both }).toEqual({
      seen: [
        { id: "paused", of: { site: "shop.example" }, website: "shop.example", assistant: { entry: "stdio", profile: "desk" }, tasks: ["Task paused", "Another task"], end: { state: "interrupted", cause: "accountPaused" }, last: undefined, lines: 0 },
        { id: "given-up", of: { account }, website: "shop.example", assistant: { entry: "desktop" }, tasks: ["Task given-up", "Another task"], end: { state: "notDone", reason: "The page has no invoice." }, last: undefined, lines: 0 },
        { id: "done", of: { account }, website: "shop.example", assistant: { entry: "stdio", profile: "desk" }, tasks: ["Task done", "Another task"], end: { state: "done" }, last: ["click", "Download invoice"], lines: 0 },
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
    const requests = [{ account: bob }, { site: "https://SHOP.example/cart" }, { recording: "of-alice" }, { recording: "nowhere" }, { account: "nobody" }];
    const answers = [];
    for (const request of requests) answers.push(idsIn(await listed(engine, request)));
    expect(answers).toEqual([["of-bob"], ["of-codex", "of-desk"], ["of-alice"], [], []]);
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
    const credentials = fileCredentials(root);
    const state = { locked: false };
    const service: typeof credentials = { ...credentials, lookup: (ref) => Effect.suspend(() => (state.locked && ref.purpose === "capture" ? Effect.succeed(unavailable("DefaultLocked")) : credentials.lookup(ref))) };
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
