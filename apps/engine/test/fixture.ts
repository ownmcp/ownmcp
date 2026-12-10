import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BunServices } from "@effect/platform-bun";
import { bindAppChrome } from "@ownmcp/browser/executor";
import { layoutIn } from "@ownmcp/browser/profile";
import { type Generation, generation } from "@ownmcp/browser/supervisor";
import type { Grant, Level } from "@ownmcp/contracts/grant";
import { validateRecipe } from "@ownmcp/format/document";
import { Duration, Effect, Exit, Fiber, Layer, Option, Result, Scope } from "effect";
import { Digest } from "effect/crypto";
import { opened, signIn, started } from "../../../packages/browser/test/chrome.ts";
import { withJournal } from "../../../packages/core/test/journal-store.ts";
import { startSite } from "../../../fixtures/site/harness.ts";
import type { Operation } from "../../../fixtures/site/site.ts";
import { layerActions, platformToolOf } from "../src/actions.ts";
import { daemon, Mirror } from "../src/daemon.ts";
import { endpoint } from "../src/endpoint.ts";
import { layerProfiles, Profiles } from "../src/profiles.ts";
import { layerMirrorAnswersInMemory, layerRecipePlatform } from "../src/recipe-platform.ts";
import { recipeTools } from "../src/recipe-tools.ts";
import { SessionTransport } from "../src/session.ts";
import { makeToolbox } from "../src/tools.ts";
import { connect, Transport } from "../src/transport.ts";
import { buildEngine, type CallResult, type Connected, isMessage, july, type Message } from "./harness.ts";

const recipeFile = path.join(import.meta.dir, "../../../fixtures/site/recipe/recipe.json");
const account = "ada";
const proof = { url: "/session", subject: ["account", "id"] };
const operations: ReadonlyArray<Operation> = ["conversations", "compose", "messages", "send"];

const compiled = validateRecipe(fs.readFileSync(recipeFile));
if (Result.isFailure(compiled)) throw new Error(`The fixture recipe is refused: ${JSON.stringify(compiled.failure)}`);
const recipe = compiled.success;
const tools = recipeTools(recipe);

const work = fs.mkdtempSync(path.join(tmpdir(), "ownmcp-fixture-"));
const home = fs.mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-fixture-home-"));

let site: Awaited<ReturnType<typeof startSite>>;
let shim = "";
let browser: Generation;
const browserScope = Effect.runSync(Scope.make());

const inherited = Object.fromEntries(Object.entries(process.env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value] as const])));
const environment = process.platform === "win32" ? inherited : { ...inherited, HOME: home };

const isolatedEndpoint =
  process.platform === "win32"
    ? endpoint
    : Effect.acquireUseRelease(
        Effect.sync(() => {
          const before = process.env["HOME"];
          process.env["HOME"] = home;
          return before;
        }),
        () => endpoint,
        (before) =>
          Effect.sync(() => {
            if (before === undefined) delete process.env["HOME"];
            else process.env["HOME"] = before;
          }),
      );

const grantOf = (profile: string, level: Level): Grant => ({ principal: { entry: "stdio", profile }, selection: { kind: "allAccounts", defaultLevel: level }, tools: { kind: "all" }, entries: [] });

const answerOf = (result: CallResult) => {
  if (result.isError !== true) return result.structuredContent;
  const error = isMessage(result._meta) ? result._meta["ownmcp/error"] : undefined;
  return isMessage(error) ? error["class"] : "unclassified";
};

const requests = async () => Object.fromEntries(await Promise.all(operations.map(async (operation) => [operation, (await site.run(site.site.count(operation))).requests] as const)));

const sent = async (before: Readonly<Record<string, number>>) => {
  const after = await requests();
  return Object.fromEntries(operations.flatMap((operation) => ((after[operation] ?? 0) - (before[operation] ?? 0) === 0 ? [] : [[operation, (after[operation] ?? 0) - (before[operation] ?? 0)] as const])));
};

type Stage = {
  readonly call: (profile: string, tool: string, input: Message) => Promise<unknown>;
  readonly signInAs: (who: "a" | "b") => Promise<void>;
};

const listening = (target: Effect.Success<typeof endpoint>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 200; attempt++) {
      const duplex = yield* connect(target);
      if (duplex !== "absent") return duplex.destroy();
      yield* Effect.sleep(Duration.millis(50));
    }
    return yield* Effect.die(new Error(`No engine listened on ${target.path}.`));
  });

const staged = <A>(use: (stage: Stage) => Promise<A>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const page = yield* opened(browser, site.site.origin);
        yield* Effect.addFinalizer(() => Effect.ignore(browser.call("Target.closeTarget", { targetId: page.targetId })));
        yield* signIn(page, "a");
        const executor = yield* bindAppChrome({ generation: browser, current: Effect.succeed(Option.some(browser)), target: page.targetId, account, subject: "a", origin: site.site.origin, proof });
        const directory = fs.mkdtempSync(path.join(work, "engine-"));
        const profilesFile = path.join(directory, "profiles.json");
        fs.writeFileSync(profilesFile, JSON.stringify({ profiles: [{ id: "default", desktopControl: true }, { id: "work", desktopControl: true }] }));
        return yield* withJournal(
          path.join(directory, "journal.sqlite"),
          (journal) =>
            Effect.gen(function* () {
              const profiles = layerProfiles(profilesFile);
              const platform = layerRecipePlatform({ recipe, tools, journal, accounts: [{ account, executor }] }).pipe(Layer.provide(Layer.mergeAll(profiles, Digest.layerWebCrypto, layerMirrorAnswersInMemory)));
              const context = yield* Layer.build(Layer.mergeAll(Transport.layer, SessionTransport.native(60_000), layerActions.pipe(Layer.provide(platform)), Layer.succeed(Mirror)({ _tag: "Absent" }), platform).pipe(Layer.provideMerge(profiles)));
              yield* Effect.provideContext(
                Effect.flatMap(Profiles, (held) => Effect.andThen(held.setGrant(grantOf("default", "readWrite")), held.setGrant(grantOf("work", "read")))),
                context,
              );
              const toolbox = Effect.flatMap(
                Effect.forEach(tools, ({ definition }) => platformToolOf(definition)),
                (built) => makeToolbox({ tools: built, resources: [] }),
              ).pipe(Effect.provideContext(context));
              const target = yield* isolatedEndpoint;
              const engine = yield* Effect.forkChild(daemon(toolbox, target).pipe(Effect.provideContext(context)));
              yield* listening(target);
              const clients = new Map<string, Connected>();
              const clientOf = async (profile: string) => {
                const known = clients.get(profile);
                if (known !== undefined) return known;
                const client = await july.connect({ command: shim, env: environment, args: ["--client-profile", profile] });
                clients.set(profile, client);
                return client;
              };
              const stage: Stage = {
                call: async (profile, tool, input) => answerOf(await (await clientOf(profile)).callTool(tool, input)),
                signInAs: async (who) => {
                  await Effect.runPromise(signIn(page, who));
                },
              };
              const result = yield* Effect.promise(() => use(stage));
              yield* Effect.promise(() => Promise.all([...clients.values()].map((client) => client.close().catch(() => undefined))));
              yield* Fiber.interrupt(engine);
              return result;
            }),
          { generation: "fresh" },
        );
      }),
    ).pipe(Effect.provide(BunServices.layer)),
  );

beforeAll(async () => {
  site = await startSite(Number(new URL(Object.values(recipe.document.operations)[0]?.origin ?? "").port));
  shim = await buildEngine(work);
  const directory = fs.mkdtempSync(path.join(work, "chrome-"));
  const chosen = process.env["OWNMCP_E2E_CHROME"];
  const launched = chosen === undefined ? started(directory) : generation({ executable: chosen, layout: layoutIn(directory) });
  browser = await Effect.runPromise(launched.pipe(Effect.provideService(Scope.Scope, browserScope), Effect.provide(BunServices.layer)));
}, 300_000);

afterAll(async () => {
  await Effect.runPromise(Scope.close(browserScope, Exit.void));
  await site.close();
  fs.rmSync(work, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

const sendInput = (intentId: string) => ({ account, conversation: "a-1", text: `Sent with ${intentId}`, intentId });

describe("the fixture recipe over the engine, the Chrome executor and an MCP client", () => {
  test("a write retried with the same intent id reaches the site once, and a changed text under that id is refused with no request", async () => {
    const before = await requests();
    const seen = await staged(async ({ call }) => ({
      first: await call("default", "send_message", sendInput("retried")),
      retry: await call("default", "send_message", sendInput("retried")),
      changed: await call("default", "send_message", { ...sendInput("retried"), text: "Changed under retried" }),
    }));
    const messages = await site.run(site.site.messages("a-1"));
    expect({ ...seen, sent: await sent(before), stored: messages.filter(({ text }) => text === "Sent with retried").length }).toEqual({
      first: { conversationId: "a-1", messageId: expect.any(String) },
      retry: { duplicateOf: expect.any(String), outcome: "committed" },
      changed: "InputInvalid",
      sent: { conversations: 1, compose: 1, send: 1 },
      stored: 1,
    });
  }, 120_000);

  test("a read reaches the site once, and the next read within its maximum age answers from the mirror", async () => {
    const before = await requests();
    const seen = await staged(async ({ call }) => ({ first: await call("default", "read_conversation_info", { account, conversation: "a-2" }), second: await call("default", "read_conversation_info", { account, conversation: "a-2" }) }));
    expect({ ...seen, sent: await sent(before) }).toEqual({ first: { id: "a-2", title: "Conversation 2 of Ada" }, second: { id: "a-2", title: "Conversation 2 of Ada" }, sent: { conversations: 1 } });
  }, 120_000);

  test("a 429 answer stores the cooldown, and the next read is refused with no request", async () => {
    const before = await requests();
    await site.run(site.site.throttle("conversations"));
    const seen = await staged(async ({ call }) => ({ throttled: await call("default", "read_conversation_info", { account, conversation: "a-3" }), next: await call("default", "read_conversation_info", { account, conversation: "a-3" }) }));
    expect({ ...seen, sent: await sent(before) }).toEqual({ throttled: "Cooldown", next: "Cooldown", sent: { conversations: 1 } });
  }, 120_000);

  test("a client whose grant lacks the write is refused before any request", async () => {
    const before = await requests();
    const seen = await staged(async ({ call }) => ({ write: await call("work", "send_message", sendInput("ungranted")) }));
    expect({ ...seen, sent: await sent(before) }).toEqual({ write: "GrantDenied", sent: {} });
  }, 120_000);

  test("the session of the other account in the bound tab gives SessionChanged, and no write reaches the site", async () => {
    const seen = await staged(async ({ call, signInAs }) => {
      await signInAs("b");
      const before = await requests();
      const read = await call("default", "read_conversation_info", { account, conversation: "a-4" });
      const write = await call("default", "send_message", sendInput("switched"));
      return { read, write, sent: await sent(before) };
    });
    expect(seen).toEqual({ read: "SessionChanged", write: "SessionChanged", sent: {} });
  }, 120_000);
});
