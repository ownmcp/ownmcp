import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { AuthorInput } from "@ownmcp.dev/contracts/authoring";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import { Cause, type Context, Effect, Exit, Layer, Logger, Option, PubSub, Result } from "effect";
import { Reactivity } from "effect/reactivity";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import type { Generation } from "../../../../packages/browser/supervisor.ts";
import { makeKeys } from "../../../../packages/browser/test/author.ts";
import { removeOnceReleased } from "../../../../packages/browser/test/removal.ts";
import { Carrier } from "../../../../packages/mirror/carrier.ts";
import { Credentials } from "../../../../packages/mirror/credential.ts";
import { carrier } from "../../../../packages/mirror/test/support.ts";
import { AccountRegistry, Recipes } from "../../src/accounts.ts";
import { Authoring } from "../../src/authoring.ts";
import type { Instrument } from "../../src/lease.ts";
import { actingAs } from "../../src/profiles.ts";
import { SavedAccounts } from "../../src/saved-accounts.ts";
import { foundIn } from "../../src/sign-in-finding.ts";
import { authoringIn, recordedEnds } from "../authoring-engine.ts";
import { chromeBrowser, enrolmentWith } from "../connect-engine.ts";
import { journalCellsWith } from "../journal-cells.ts";
import { integration } from "../platform-engine.ts";
import { capturesAt, closesWindow, inPageOf, signedInAs, temporary } from "./recording.ts";


const from = Date.now();
const say = (...all: ReadonlyArray<unknown>) => console.log(`PROBE ${Date.now() - from}`, ...all.map((one) => (typeof one === "string" ? one : JSON.stringify(one)?.slice(0, 260))));
const heard = new Set(["Fetch.requestPaused", "Target.targetCreated", "Target.targetDestroyed", "Network.responseReceived", "Page.frameNavigated", "Network.loadingFailed"]);
const spied = (chrome: Generation, at: number): Generation => {
  Effect.runFork(Effect.scoped(Effect.flatMap(chrome.events, (queue) => Effect.forever(Effect.map(PubSub.take(queue), ({ method, params, sessionId }) => { if (heard.has(method)) say(at, "<-", method, sessionId?.slice(0, 4) ?? "browser", method === "Fetch.requestPaused" ? { frame: (params as any).frameId, url: (params as any).request.url } : (params as any)?.targetInfo ?? (params as any)?.frame?.url ?? params); })))));
  return { ...chrome, call: (method, params, sessionId, within) => Effect.suspend(() => { const began = Date.now(); const what = `${method} ${JSON.stringify(params)?.slice(0, 160)} ${sessionId?.slice(0, 4) ?? "browser"}`; const late = setTimeout(() => say(at, "OPEN after 1 s", what), 1000); return Effect.onExit(chrome.call(method, params, sessionId, within), (exit) => Effect.sync(() => { clearTimeout(late); say(at, "->", what, `${Date.now() - began} ms`, Exit.isSuccess(exit) ? (method === "Target.createTarget" || method === "Target.attachToTarget" || method === "Runtime.evaluate" ? exit.value : "") : String(Cause.squash(exit.cause))); })); }) };
};

const roots: Array<string> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await removeOnceReleased(root);
});

const assistant = actingAs("default");

const everyAccount: Grant = { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] };

type Services = Effect.Success<ReturnType<typeof authoringIn>> extends Context.Context<infer R> ? R : never;

interface World {
  readonly root: string;
  readonly site: FixtureSite["Service"];
  readonly started: ReadonlyArray<Generation>;
}

const inEngine = <A, E>(use: (world: World) => Effect.Effect<A, E, Services>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const [root, aside] = [temporary("ownmcp-authoring-"), temporary("ownmcp-captures-")];
        roots.push(root, aside);
        writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: true }], grants: [everyAccount] }));
        const started: Array<Generation> = [];
        const instrument: Instrument = (_, chrome) => Effect.sync(() => { const seen = spied(chrome, started.length); started.push(seen); return seen; });
        const captures = yield* capturesAt(aside);
        const store = { ...recordedEnds().store, openIn: ({ account }: { readonly account: string }, _: string, opening: Parameters<typeof captures.open>[1]) => captures.open(account.startsWith("website:") ? { _tag: "Site", site: "a website" } : { _tag: "Account", account }, opening) };
        const services = yield* authoringIn(root, enrolmentWith(chromeBrowser(root, instrument), "installed"), store, [site.origin, site.secondOrigin]);
        return yield* Effect.provideContext(use({ root, site, started }), services);
      }).pipe(Effect.provideService(Credentials, makeKeys().service), Effect.provideService(Carrier, carrier), Effect.provide(Reactivity.layer)),
    ).pipe(Effect.provide(Layer.merge(layerWith({ ports: fixedPorts }), Logger.layer([Logger.consolePretty()])))),
  );

const signedOutAccount = (origin: string) =>
  Effect.gen(function* () {
    const [saved, registry, recipes] = [yield* SavedAccounts, yield* AccountRegistry, yield* Recipes];
    const recipe = Option.getOrThrow(recipes.of(integration));
    const found = foundIn(recipe, recipes.sameIdOf(recipe), new Map([[origin, { _tag: "Subject", subject: "a" }]]));
    if (found._tag !== "Expected") return yield* Effect.die(new Error("The recipe finds nobody."));
    const published = yield* saved.publish(yield* saved.prepare(integration), found.person, "several");
    if (published._tag !== "Connected") return yield* Effect.die(new Error(`The account did not connect: ${published._tag}.`));
    yield* registry.apply(published.account, { _tag: "SignedOutSeen", connection: published.connection });
    return published.account;
  });

const heldOf = (account: string) =>
  Effect.gen(function* () {
    const held = (yield* (yield* AccountRegistry).known).find((row) => row.account === account)?.held;
    return held === undefined || !("connection" in held) ? undefined : { connection: held.connection, isMarked: "signedOut" in held && held.signedOut === true };
  });

const acting = (id: string) =>
  Effect.map(Authoring, ({ act }) => {
    let after = id;
    return (input: AuthorInput) =>
      Effect.map(Effect.result(act(assistant, id, input)), (answer) => {
        if (Result.isFailure(answer)) return answer.failure._tag === "AuthorFailure" ? answer.failure.cause._tag : answer.failure._tag;
        after = answer.success.id;
        return answer.success.outcome;
      }).pipe((done) => ({ done, last: () => after }));
  });

const controls = (act: Effect.Success<ReturnType<typeof acting>>, origin: string, from: string) =>
  Effect.gen(function* () {
    let after = from;
    const outcomes: Array<string> = [];
    const step = (input: (after: string) => AuthorInput) =>
      Effect.gen(function* () {
        const { done, last } = act(input(after));
        outcomes.push(yield* done);
        after = last();
      });
    yield* step((after) => ({ action: "navigate", after, address: `${origin}/controls` }));
    yield* step((after) => ({ action: "type", after, target: { role: "textbox", name: "Note" }, text: "Tamsin" }));
    yield* step((after) => ({ action: "click", after, target: { role: "button", name: "Save" } }));
    return { outcomes, after };
  });

const visits = {
  "the person signs in": { does: signedInAs("a"), after: ["navigated", "delivered", "delivered"], repaired: true },
  "the person stops at a check page": { does: `location.assign("/checkpoint/challenge/token-7")`, after: ["navigated", "delivered", "delivered"], repaired: false },
} as const;

describe("a recording in an account that is marked as signed out", () => {
  for (const [what, { does, after, repaired }] of Object.entries(visits))
    test(`runs every action before and after the window, in the same recording, when ${what}`, async () => {
      const seen = await inEngine(({ site, started }) =>
        Effect.gen(function* () {
          const account = yield* signedOutAccount(site.origin);
          const authoring = yield* Authoring;
          const id = yield* authoring.start(assistant, { account, address: `${site.origin}/`, tasks: ["Save a note"] });
          const act = yield* acting(id);
          const first = yield* heldOf(account);
          const before = yield* controls(act, site.origin, id);
          yield* authoring.show(assistant, id);
          yield* inPageOf(started.at(-1), does);
          yield* closesWindow(started.at(-1));
          const second = yield* controls(act, site.origin, before.after);
          const last = yield* heldOf(account);
          const end = yield* authoring.end(assistant, id);
          return { before: before.outcomes, after: second.outcomes, marked: [first?.isMarked, last?.isMarked], raised: (last?.connection ?? 0) - (first?.connection ?? 0), end: end.state };
        }),
      );
      expect(seen).toEqual({ before: ["navigated", "delivered", "delivered"], after: [...after], marked: [true, !repaired], raised: repaired ? 1 : 0, end: "done" });
    }, 120_000);

  test("refuses each action once its recipe is withdrawn", async () => {
    const seen = await inEngine(({ site }) =>
      Effect.gen(function* () {
        const account = yield* signedOutAccount(site.origin);
        const authoring = yield* Authoring;
        const id = yield* authoring.start(assistant, { account, address: `${site.origin}/`, tasks: [] });
        const act = yield* acting(id);
        const before = yield* controls(act, site.origin, id);
        const recipes = yield* Recipes;
        recipes.withdraw([Option.getOrThrow(recipes.of(integration))]);
        const pages = (yield* site.count("page")).requests;
        const after = yield* controls(act, site.origin, before.after);
        const again = yield* Effect.result(authoring.start(assistant, { account, address: `${site.origin}/`, tasks: [] }));
        return { before: before.outcomes, after: after.outcomes, pages: (yield* site.count("page")).requests - pages, again: again._tag };
      }),
    );
    expect(seen).toMatchObject({ before: ["navigated", "delivered", "delivered"], pages: 0, again: "Failure" });
    expect(seen.after.every((outcome) => outcome !== "navigated" && outcome !== "delivered")).toBe(true);
  }, 120_000);
});

test("the journal names neither the address nor the text of a recording without an account, and one in an account names its website", async () => {
  const seen = await inEngine(({ root, site }) =>
    Effect.gen(function* () {
      const authoring = yield* Authoring;
      const words = [new URL(site.origin).hostname, "Tamsin"];
      const recorded = (account?: string) =>
        Effect.gen(function* () {
          const id = yield* authoring.start(assistant, { ...(account === undefined ? {} : { account }), address: `${site.origin}/controls`, tasks: ["Save a note"] });
          const { outcomes } = yield* controls(yield* acting(id), site.origin, id);
          yield* authoring.end(assistant, id);
          return outcomes;
        });
      const free = yield* recorded();
      const afterFree = yield* journalCellsWith(root, words);
      yield* recorded(yield* signedOutAccount(site.origin));
      return { free, afterFree, afterAccount: yield* journalCellsWith(root, words) };
    }),
  );
  expect(seen).toEqual({ free: ["navigated", "delivered", "delivered"], afterFree: [], afterAccount: ["claim.origin"] });
}, 120_000);
