import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { actions, wholeWrite } from "@ownmcp/actions/registry";
import { Effect, Layer, Option } from "effect";
import { RpcClient, RpcServer } from "effect/rpc";
import { layerNoPlatform } from "../test/admission-seams.ts";
import { noEdit } from "../test/grants.ts";
import { scratch } from "../test/harness.ts";
import { layerActionsFor } from "./actions.ts";
import { ClientConfigurator, type Configurator } from "./clients/configurator.ts";
import { layerDeviceActivity } from "./device-activity.ts";
import { closedGrant, freshGrant, layerProfiles, owner, stdio } from "./profiles.ts";

const connected = Effect.gen(function* () {
  const onRequest = yield* wholeWrite(actions);
  const { client, write } = yield* RpcClient.makeNoSerialization(actions, { onFromClient: ({ message }): Effect.Effect<void> => server.write(0, message, { onRequest }) });
  const server = yield* RpcServer.makeNoSerialization(actions, { onFromServer: write });
  return client;
});

type Client = Effect.Success<typeof connected>;

const store = () => path.join(scratch("client-connect"), "profiles.json");

const served = async <A, E>(file: string, program: (client: Client) => Effect.Effect<A, E>) => {
  const launched: [string, string][] = [];
  const configurator: Configurator = {
    connect: ({ client, profile }) => Effect.sync(() => (launched.push([client.id, profile]), { state: "already_configured" as const, destination: "" })),
    undo: () => Effect.succeed({ state: "already_absent", destination: "" }),
    reconcile: Effect.void,
  };
  const answer = await Effect.runPromise(
    Effect.scoped(Effect.flatMap(connected, program)).pipe(
      Effect.provide(layerActionsFor(owner).pipe(Layer.provideMerge(Layer.mergeAll(layerProfiles(file).pipe(Layer.provide(layerNoPlatform)), layerNoPlatform, layerDeviceActivity(`${file}.activity`))))),
      Effect.provideService(ClientConfigurator, Option.some(configurator)),
    ),
  );
  return { answer, launched };
};

const listed = (client: Client) => Effect.map(client["client list"]({}), ({ profiles }) => profiles.map(({ id, desktopControl }) => [id, desktopControl]));

const grantOf = (client: Client, profile: string) => client["client access"]({ principal: stdio(profile) });

describe("client connect", () => {
  test("gives each assistant a profile of its own, and the programs that read one file share theirs", async () => {
    const { answer, launched } = await served(store(), (client) =>
      Effect.andThen(
        Effect.forEach(["claude-code", "codex-cli", "codex-desktop"] as const, (id) => client["client connect"]({ client: id })),
        listed(client),
      ),
    );
    expect({ answer, launched }).toEqual({
      answer: [
        ["default", true],
        ["claude-code", true],
        ["codex-cli", true],
      ],
      launched: [
        ["claude-code", "claude-code"],
        ["codex-cli", "codex-cli"],
        ["codex-desktop", "codex-cli"],
      ],
    });
  });

  test("starts a new profile with Read and write for all accounts, and makes the profile that the caller names", async () => {
    const { answer, launched } = await served(store(), (client) => Effect.andThen(client["client connect"]({ client: "claude-code", profile: "work" }), grantOf(client, "work")));
    expect({ grant: answer.grant, launched }).toEqual({ grant: freshGrant(stdio("work")), launched: [["claude-code", "work"]] });
  });

  test("keeps the rights of a profile on a second connect and on an undo, and a change of one profile leaves the others", async () => {
    const file = store();
    const closed = closedGrant(stdio("claude-code"));
    const { answer } = await served(file, (client) =>
      Effect.gen(function* () {
        yield* client["client connect"]({ client: "claude-code" });
        yield* client["client connect"]({ client: "codex-cli" });
        const { revision } = yield* grantOf(client, "claude-code");
        yield* client["client grant"]({ grant: closed, expectedRevision: revision, edit: noEdit });
        yield* client["client group"]({ id: "claude-code", desktopControl: false });
        yield* client["client undo"]({ client: "claude-code" });
        yield* client["client connect"]({ client: "claude-code" });
        return { profiles: yield* listed(client), claude: (yield* grantOf(client, "claude-code")).grant, codex: (yield* grantOf(client, "codex-cli")).grant };
      }),
    );
    expect(answer).toEqual({
      profiles: [
        ["default", true],
        ["claude-code", false],
        ["codex-cli", true],
      ],
      claude: closed,
      codex: freshGrant(stdio("codex-cli")),
    });
    expect((await served(file, listed)).answer).toEqual(answer.profiles);
  });

  test("starts every new profile without access once the stored profiles were unreadable, also after a restart", async () => {
    const file = store();
    fs.writeFileSync(file, "{");
    await served(file, (client) => client["client connect"]({ client: "claude-code" }));
    const { answer } = await served(file, (client) => Effect.andThen(client["client connect"]({ client: "codex-cli" }), Effect.all({ profiles: listed(client), claude: grantOf(client, "claude-code"), codex: grantOf(client, "codex-cli") })));
    expect({ profiles: answer.profiles, claude: answer.claude.grant, codex: answer.codex.grant }).toEqual({
      profiles: [
        ["default", false],
        ["claude-code", false],
        ["codex-cli", false],
      ],
      claude: closedGrant(stdio("claude-code")),
      codex: closedGrant(stdio("codex-cli")),
    });
  });
});
