import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { launchOf, type LocalClient } from "@ownmcp/actions/clients";
import { actions, wholeWrite } from "@ownmcp/actions/registry";
import type { AccountState } from "@ownmcp/contracts/grant";
import { Effect, Layer, Option, Result, type Scope } from "effect";
import { RpcClient, RpcServer } from "effect/rpc";
import { layerNoPlatform, mirrorIn } from "../test/admission-seams.ts";
import { configuratorIn, definition, destinationIn, prepareDirectory, type Root, rootIn } from "../test/configurator-fixture.ts";
import { scratch } from "../test/harness.ts";
import { keyFile } from "../test/mirror-start.ts";
import { type FixtureOptions, platformAt, seedAccounts } from "../test/platform-engine.ts";
import { Installed } from "./accounts.ts";
import { layerActionsFor } from "./actions.ts";
import { ClientConfigurator } from "./clients/configurator.ts";
import { entryText } from "./clients/document.ts";
import { freshInstallation, installationFile } from "./clients/installation.ts";
import { Mirror } from "./daemon.ts";
import { type ActionCaller, actingAs, layerProfiles, owner } from "./profiles.ts";

const connected = Effect.gen(function* () {
  const onRequest = yield* wholeWrite(actions);
  const { client, write } = yield* RpcClient.makeNoSerialization(actions, { onFromClient: ({ message }): Effect.Effect<void> => server.write(0, message, { onRequest }) });
  const server = yield* RpcServer.makeNoSerialization(actions, { onFromServer: write });
  return client;
});

type Client = Effect.Success<typeof connected>;

type Known = Installed["known"];

const registered = (states: { readonly [account: string]: AccountState }): Known =>
  Effect.succeed(Object.entries(states).map(([account, state], at) => ({ account, integration: "site", number: at + 1, placement: "device", state })));

const secret = "sk-neighbour-0452";

type Setup = { readonly where?: Root; readonly known?: Known; readonly mirror?: Mirror["Service"]; readonly caller?: ActionCaller };

const served = <A, E>(program: (client: Client) => Effect.Effect<A, E, Scope.Scope>, { where, known = registered({}), mirror, caller = owner }: Setup) =>
  Effect.gen(function* () {
    const configurator = where === undefined ? Option.none() : Option.some(yield* Effect.orDie(configuratorIn(where, { qualifies: () => Effect.die(new Error("The read asks for no build.")) })));
    return yield* Effect.scoped(Effect.flatMap(connected, program)).pipe(
      Effect.provide(layerActionsFor(caller).pipe(Layer.provideMerge(Layer.merge(layerProfiles(path.join(scratch("setup-profiles"), "profiles.json")).pipe(Layer.provide(layerNoPlatform)), layerNoPlatform)))),
      Effect.provideService(ClientConfigurator, configurator),
      Effect.provideService(Installed, { known, integrationOf: () => Option.none() }),
      (served) => (mirror === undefined ? served : Effect.provideService(served, Mirror, mirror)),
    );
  });

const setupOf = (setup: Setup) => Effect.runPromise(Effect.scoped(served((client) => Effect.result(client["client setup"]({})), setup)));

const written = (where: Root, client: LocalClient, text: string) => {
  prepareDirectory(where, client);
  fs.writeFileSync(destinationIn(where, client), text);
};

const storesAt = (root: string, options: FixtureOptions = {}) => {
  const fixture = platformAt(root, options);
  return { fixture, started: Effect.map(Layer.build(fixture.platform), mirrorIn) };
};

describe("client setup", () => {
  test("names per program the state of its entry and per account its sign-in and the last opening of its store, with no key asked for, no operation written and no byte of another entry", async () => {
    const where = rootIn("setup");
    await setupOf({ where });
    const id = fs.readFileSync(installationFile(where.data), "utf8").trim();
    const [claude, codex, grok] = [definition("claude-code"), definition("codex-cli"), definition("grok-terminal")];
    const entryOf = (client: LocalClient, installation: string) => client.entries.stdio(launchOf(where.command, "default", installation));
    written(where, claude, JSON.stringify({ mcpServers: { other: { command: "other", env: { TOKEN: secret } }, ownmcp: entryOf(claude, id) } }));
    written(where, codex, `[mcp_servers.other.env]\nTOKEN = "${secret}"\n\n${entryText(codex.format, entryOf(codex, freshInstallation()))}`);
    written(where, grok, "{");
    const root = scratch("setup-stores");
    await seedAccounts(root, ["a", "b", "c", "d", "e"]);
    fs.rmSync(keyFile(root, { purpose: "mirror", account: "c", generation: "g1" }));
    const { fixture, started } = storesAt(root, { unavailable: (ref) => ref.purpose === "mirror" && ref.account === "b" });
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const mirror = yield* started;
          if (mirror._tag !== "Started") return yield* Effect.die(new Error(`The mirror is ${mirror._tag}.`));
          for (const account of ["a", "b", "c", "e"]) yield* Effect.exit(mirror.handles.borrow(account, () => Effect.void));
          const asked = fixture.keyLookups();
          const answer = yield* served((client) => client["client setup"]({}), {
            where,
            known: registered({ a: "active", b: "active", c: "active", d: "active", e: "signedOut" }),
            mirror: { current: Effect.succeed(mirror), opened: Effect.void, ensure: Effect.die(new Error("The read starts no store.")) },
          });
          return { answer, asked: fixture.keyLookups() - asked };
        }),
      ),
    );
    expect({ ...seen, answer: { ...seen.answer, clients: seen.answer.clients.map(({ client, registration }) => [client, registration.state]) } }).toEqual({
      answer: {
        clients: [
          ["claude-desktop", "absent"],
          ["claude-code", "valid"],
          ["grok-build", "absent"],
          ["codex-cli", "other_installation"],
          ["codex-desktop", "other_installation"],
          ["grok-terminal", "unknown"],
        ],
        accounts: [
          { account: "a", session: "unknown", store: "ready" },
          { account: "b", session: "unknown", store: "locked" },
          { account: "c", session: "unknown", store: "key_missing" },
          { account: "d", session: "unknown", store: "unknown" },
          { account: "e", session: "signed_out", store: "ready" },
        ],
        relay: "not_configured",
      },
      asked: 0,
    });
    expect(JSON.stringify(seen)).not.toContain(secret);
  });

  test("answers without accounts while their register fails or never answers, and with unknown entries where no configurator runs", async () => {
    const where = rootIn("setup-register");
    const shown = async (setup: Setup) => Result.map(await setupOf(setup), ({ clients, accounts }) => ({ states: [...new Set(clients.map(({ registration }) => registration.state))], accounts }));
    expect({
      failed: await shown({ where, known: Effect.fail({ _tag: "StoreRefused" }) }),
      silent: await shown({ where, known: Effect.never }),
      empty: await shown({ where }),
      without: await shown({ known: registered({ a: "disconnected" }) }),
    }).toEqual({
      failed: Result.succeed({ states: ["absent"], accounts: undefined }),
      silent: Result.succeed({ states: ["absent"], accounts: undefined }),
      empty: Result.succeed({ states: ["absent"], accounts: [] }),
      without: Result.succeed({ states: ["unknown"], accounts: [{ account: "a", session: "unknown", store: "unknown" }] }),
    });
  });

  test("names the reason for every account when the key of the store register is refused or gone, and none before the first store", async () => {
    const storeIn = (root: string, options: FixtureOptions = {}) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const mirror = yield* storesAt(root, options).started;
            const answer = yield* served((client) => client["client setup"]({}), { known: registered({ a: "active" }), mirror: { current: Effect.succeed(mirror), opened: Effect.never, ensure: Effect.die(new Error("The read starts no store.")) } });
            return [mirror._tag, answer.accounts?.[0]?.store];
          }),
        ),
      );
    const root = scratch("setup-register-key");
    const before = await storeIn(scratch("setup-no-store"));
    await seedAccounts(root, ["a"]);
    const refused = await storeIn(root, { unavailable: (ref) => ref.account === "fence" });
    fs.rmSync(keyFile(root, { purpose: "journal", account: "fence", generation: "0" }));
    expect({ before, refused, gone: await storeIn(root) }).toEqual({ before: ["Absent", "unknown"], refused: ["Unavailable", "locked"], gone: ["Unavailable", "key_missing"] });
  });

  test("answers the owner alone", async () => {
    expect(await setupOf({ caller: actingAs("default") })).toEqual(Result.fail({ _tag: "GrantDenied" }));
  });
});
