import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { LocalClient } from "@ownmcp.dev/actions/clients";
import { accountLayout } from "@ownmcp.dev/browser/profile";
import { preface } from "@ownmcp.dev/protocol/interface";
import { Deferred, Effect, Exit, Fiber, Layer, Logger, Schema } from "effect";
import { layerNoMirror, layerNoPlatform } from "../test/admission-seams.ts";
import { launchIn } from "../test/client-entry.ts";
import { configuratorIn, definition, destinationIn, outcomeOf, prepareDirectory, privateOnWindows, rootIn, using } from "../test/configurator-fixture.ts";
import { type Environment, isolatedEnvironment, type Message, requestLines, run, scratch, until, within } from "../test/harness.ts";
import { callAction, fixtureSite, mcpAt, platformAt, runDaemon, servesFrom, testEndpoint, testEngine } from "../test/platform-engine.ts";
import { assistantAt, closeAll, grantedIn, joinedIn, startedAt } from "../test/registered-accounts.ts";
import { dataIn, entryArguments, installationAt } from "../test/stdio-arguments.ts";
import { layerActions } from "./actions.ts";
import { ClientConfigurator } from "./clients/configurator.ts";
import { installationFile } from "./clients/installation.ts";
import { ownTest } from "./clients/programs.ts";
import { Broken, daemon } from "./daemon.ts";
import type { Endpoint } from "./endpoint.ts";
import { layerProfiles } from "./profiles.ts";
import { SessionTransport } from "./session.ts";
import { makeToolbox } from "./tools.ts";
import { connect, Transport } from "./transport.ts";
import { version } from "./version.ts";

const other = "abcdefghijklmnopqrstuvwxyz";

const notFound = { code: -32601, message: "Method not found" };

const refusal = {
  code: -32602,
  message:
    "InstallationUnavailable (installation_unavailable): This assistant is set up for another installation of OwnMCP. Run `ownmcp client connect` for it and change its entry as shown.",
  data: { code: "installation_unavailable", nextAction: { kind: "ask_the_user" } },
};

const refusedAnswers = [notFound, refusal, refusal, refusal];

const unreadableReason = "The file named installation in OwnMCP's data folder cannot be read. Check that your user is allowed to read the file. If the file is damaged, you can delete it without losing your accounts or data, then connect your assistants again with ownmcp client connect.";

const LimitRows = Schema.Struct({ limits: Schema.Array(Schema.Struct({ key: Schema.String, configured: Schema.Struct({ limit: Schema.Number, revision: Schema.String }) })) });

const unreadable = {
  code: -32602,
  message: `StoreRefused (store_refused): OwnMCP cannot open a local store. ${unreadableReason}`,
  data: { code: "store_refused", nextAction: { kind: "ask_the_user" } },
};

const unreadableAnswers = [notFound, unreadable, unreadable, unreadable];

const refusedRequests = requestLines(["server/discover"], ["initialize"], ["tools/list"], ["tools/call", { name: "ownmcp_status_show", arguments: {} }]);

const servedRequests = requestLines(["server/discover"], ["tools/list"], ["tools/call", { name: "ownmcp_status_show", arguments: {} }]);

const closers: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  await closeAll();
});

const privateEnvironment = (): Environment => {
  const appData = scratch("local-app-data");
  privateOnWindows(appData);
  return { ...isolatedEnvironment(), LOCALAPPDATA: appData };
};

const repliesIn = (text: string): ReadonlyArray<Message> => text.split("\n").flatMap((line) => (line === "" ? [] : [JSON.parse(line)]));

const errorsIn = (text: string) => repliesIn(text).map(({ error }) => error);

const storeProfiles = (data: string, ids: ReadonlyArray<string>) => {
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(data, "profiles.json"), JSON.stringify({ profiles: ids.map((id) => ({ id, desktopControl: true })) }));
};

const started = async (env: Environment) => {
  const child = Bun.spawn([process.execPath, ...testEngine, "daemon"], { env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const stop = async () => {
    child.kill("SIGTERM");
    await child.exited;
  };
  closers.push(stop);
  const reader = child.stderr.pipeThrough(new TextDecoderStream()).getReader();
  const listening = async () => {
    for (let log = ""; !log.includes("listening on "); ) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`The engine ended before it listened: ${log}`);
      log += value;
    }
  };
  await within(listening(), 20_000, "The start of the engine");
  return stop;
};

const Listed = Schema.Struct({ profiles: Schema.Array(Schema.Struct({ id: Schema.String, usedAt: Schema.optionalKey(Schema.Unknown), label: Schema.optionalKey(Schema.Unknown) })) });

const usedProfiles = (listed: unknown) => Schema.decodeUnknownSync(Listed)(listed).profiles.filter(({ usedAt, label }) => usedAt !== undefined || label !== undefined).map(({ id }) => id);

describe("an assistant entry after a fresh setup of the data directory", () => {
  test("reaches the engine only with the new installation id, and an entry with the old id or none gets the refusal and leaves no use of a profile", async () => {
    const env = privateEnvironment();
    const data = dataIn(env);
    const session = async (args: ReadonlyArray<string>, requests: string) => (await run([process.execPath, ...testEngine, "stdio", ...args], { env, stdin: requests })).stdout;
    const statusIn = (text: string) => repliesIn(text).find(({ id }) => id === 3)?.["result"];
    const used = async () => usedProfiles(JSON.parse((await run([process.execPath, ...testEngine, "cli", "client", "list", "--json"], { env })).stdout));

    storeProfiles(data, ["default", "work", "gone"]);
    const stopFirst = await started(env);
    const old = entryArguments(data, "work");
    const oldGone = entryArguments(data, "gone");
    const before = statusIn(await session(old, servedRequests));
    await stopFirst();
    fs.rmSync(data, { recursive: true });
    storeProfiles(data, ["default", "work"]);
    await started(env);

    const refusedWith = async (args: ReadonlyArray<string>) => errorsIn(await session(args, refusedRequests));
    const [reissuedProfile, missingProfile, noInstallation, noArguments] = await Promise.all([refusedWith(old), refusedWith(oldGone), refusedWith(["--client-profile", "work"]), refusedWith([])]);
    const refused = { reissuedProfile, missingProfile, noInstallation, noArguments };
    const usedByRefused = await used();
    const after = statusIn(await session(entryArguments(data, "work"), servedRequests));

    const status = expect.objectContaining({ structuredContent: { version } });
    expect({ before, refused, usedByRefused, after, used: await used() }).toEqual({
      before: status,
      refused: { reissuedProfile: refusedAnswers, missingProfile: refusedAnswers, noInstallation: refusedAnswers, noArguments: refusedAnswers },
      usedByRefused: [],
      after: status,
      used: ["work"],
    });
  }, 60_000);
});

describe("a damaged installation file", () => {
  test("is what client connect names on the command line, without a step for the entry", async () => {
    const env = privateEnvironment();
    const data = dataIn(env);
    storeProfiles(data, ["default"]);
    fs.writeFileSync(installationFile(data), "damaged\n");
    await started(env);
    const connected = (...flags: ReadonlyArray<string>) => run([process.execPath, ...testEngine, "cli", "client", "connect", "--client", "codex-cli", ...flags], { env });
    const [text, json] = [await connected(), await connected("--json")];
    expect({ text: [text.exitCode, text.stderr.includes(unreadableReason), text.stderr.includes("another installation")], json: [json.exitCode, JSON.parse(json.stdout)] }).toEqual({
      text: [1, true, false],
      json: [1, { error: { _tag: "StoreRefused", reason: "installation_unreadable", code: "store_refused" } }],
    });
  }, 60_000);

  test("gives way to a new id once its owner deletes it, and the running engine keeps its accounts, sign-ins, grants, limits and profiles", async () => {
    const root = scratch("installation-deleted");
    const old = installationAt(root);
    fs.writeFileSync(installationFile(root), "damaged\n");
    const [account = ""] = await joinedIn(root, 1);
    grantedIn(root, { [account]: "readWrite" });
    const cookies = path.join(accountLayout(root, account).profile, "Default", "Cookies");
    fs.mkdirSync(path.dirname(cookies), { recursive: true });
    fs.writeFileSync(cookies, "signed in");
    const site = fixtureSite();
    const { target } = await startedAt(root, () => Effect.succeed(site.executor));
    const limits = () => callAction(target, "limit show", { account });
    const day = Schema.decodeUnknownSync(LimitRows)(await limits()).limits.find(({ key }) => key === "day");
    await callAction(target, "limit set", { account, key: "day", limit: 150, expectedRevision: day?.configured.revision ?? "" });
    const held = async () => ({
      accounts: await callAction(target, "account list", {}),
      grant: await callAction(target, "client access", { principal: { entry: "stdio", profile: "default" } }),
      limits: await limits(),
      profiles: await callAction(target, "client list", {}),
      signIn: fs.readFileSync(cookies, "utf8"),
    });
    const before = await held();
    fs.rmSync(installationFile(root));
    const refused = await answersTo(target, preface("mcp", "default", old));
    const after = await held();
    const { outcome } = await assistantAt(target);
    expect({ refused, renewed: installationAt(root) !== old, after, served: await outcome("whoami", { account }) }).toEqual({ refused: refusedAnswers, renewed: true, after: before, served: { id: account } });
    expect(Schema.decodeUnknownSync(LimitRows)(before.limits).limits.find(({ key }) => key === "day")?.configured.limit).toBe(150);
  });
});

describe("an outdated entry with limits of its owner", () => {
  const cases: ReadonlyArray<readonly [string, LocalClient["id"], (command: string, args: string) => string, string, (args: string) => string]> = [
    [
      "the limits on the tools of a Codex entry",
      "codex-cli",
      (command, args) => `[mcp_servers.ownmcp]\ncommand = ${command}\n${args}\nenabled_tools = ["ownmcp_status_show"]\ndisabled_tools = ["ownmcp_settings_set"]\ndefault_tools_approval_mode = "prompt"\n`,
      "mcp_servers.ownmcp.args",
      (args) => `args = ${args}`,
    ],
    ["a Codex entry that is switched off", "codex-cli", (command, args) => `[mcp_servers.ownmcp]\ncommand = ${command}\n${args}\nenabled = false\n`, "mcp_servers.ownmcp.args", (args) => `args = ${args}`],
    [
      "a value in the env of a JSON entry",
      "claude-code",
      (command, args) => `{ "mcpServers": { "ownmcp": { "type": "stdio", "command": ${command}, ${args}, "env": { "TOKEN": "a-secret-value" } } } }`,
      "mcpServers.ownmcp.args",
      (args) => `"args": ${args}`,
    ],
  ];

  test.each(cases)("%s: the step names the arguments alone, and the old file with them in place is served", async (_, id, fileWith, key, shown) => {
    const env = privateEnvironment();
    const data = dataIn(env);
    storeProfiles(data, ["default", "work"]);
    const where = { ...rootIn("outdated-limits"), data };
    const client = definition(id);
    prepareDirectory(where, client);
    const file = destinationIn(where, client);
    const command = JSON.stringify(where.command);
    const argumentsWith = (installation: string) => `["--client-profile", "work", "--installation", "${installation}"]`;
    const outdated = fileWith(command, shown(argumentsWith(other)));
    fs.writeFileSync(file, outdated);
    const outcome = await using(where, (configurator) => configurator.connect({ client, profile: "work" }));
    const entry = argumentsWith(installationAt(data));
    expect({ outcome: outcomeOf(outcome), file: fs.readFileSync(file, "utf8") }).toEqual({
      outcome: { ok: { state: "client_managed", destination: file, reason: "replacement", step: { kind: "add", key, entry: `${entry}\n`, after: client.after } } },
      file: outdated,
    });

    fs.writeFileSync(file, outdated.replace(argumentsWith(other), entry));
    const [, ...args] = launchIn(fs.readFileSync(file, "utf8"));
    await started(env);
    const { stdout } = await run([process.execPath, ...testEngine, "stdio", ...args], { env, stdin: servedRequests });
    expect(repliesIn(stdout).find((reply) => reply["id"] === 3)?.["result"]).toEqual(expect.objectContaining({ structuredContent: { version } }));
  }, 60_000);
});

const answersTo = async (target: Endpoint, opening: Uint8Array, requests = refusedRequests) => {
  const duplex = await Effect.runPromise(connect(target));
  if (duplex === "absent") throw new Error("The daemon does not listen.");
  await duplex.write(opening);
  await duplex.write(new TextEncoder().encode(requests));
  const reader = duplex.readable.getReader();
  const decoder = new TextDecoder();
  const read = async () => {
    let text = "";
    while (text.split("\n").length < requests.split("\n").length) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    return text;
  };
  try {
    return errorsIn(await within(read(), 10_000, "The answers of the engine"));
  } finally {
    duplex.destroy();
  }
};

const listens = async (target: Endpoint) => {
  const duplex = await Effect.runPromise(connect(target));
  if (duplex === "absent") return false;
  duplex.destroy();
  return true;
};

const engineIn = async (root: string) => {
  storeProfiles(root, ["default"]);
  const target = testEndpoint(scratch("installation-check-endpoint"));
  const engine = runDaemon(platformAt(root).place, target);
  closers.push(engine.stop);
  await engine.announced;
  const used = async () => usedProfiles(await callAction(target, "client list", {}));
  return { target, used, logs: engine.logs };
};

describe("a raw connection to the engine", () => {
  test.each([
    ["without an installation id", preface("mcp", "default")],
    ["with the id of another installation", preface("mcp", "default", other)],
  ])("%s gets Method not found for its discovery and the refusal for every other request", async (_, opening) => {
    const { target, used } = await engineIn(scratch("installation-check"));
    expect({ answers: await answersTo(target, opening), used: await used() }).toEqual({ answers: refusedAnswers, used: [] });
  });

  test.each([
    ["holds no id", (file: string) => fs.writeFileSync(file, "damaged\n")],
    ["is a directory", (file: string) => fs.mkdirSync(file)],
  ])("gets the error of the read with any id and with none while the installation file %s, the log names the reason, and the command line still answers", async (_, plant) => {
    const root = scratch("installation-unreadable");
    plant(installationFile(root));
    const { target, used, logs } = await engineIn(root);
    const answers = [await answersTo(target, preface("mcp", "default", other)), await answersTo(target, preface("mcp", "default"))];
    expect({ answers, used: await used(), logs: logs.filter((line) => line.includes("every assistant is refused")) }).toEqual({
      answers: [unreadableAnswers, unreadableAnswers],
      used: [],
      logs: ["every assistant is refused, because the installation id cannot be read: StoreRefused"],
    });
  });

  test("with the right id gets the error of the read while the installation file is blocked, and the next one is served without a restart once it is free", async () => {
    const root = scratch("installation-recovered");
    const file = installationFile(root);
    const opening = preface("mcp", "default", installationAt(root));
    fs.renameSync(file, `${file}.aside`);
    fs.mkdirSync(file);
    const { target, used } = await engineIn(root);
    const blocked = { answers: await answersTo(target, opening), used: await used() };
    fs.rmdirSync(file);
    fs.renameSync(`${file}.aside`, file);
    expect({ blocked, freed: await answersTo(target, opening, servedRequests) }).toEqual({ blocked: { answers: unreadableAnswers, used: [] }, freed: [undefined, undefined, undefined] });
  });

  test("gets the text and the next action of StorageFull while no volume space is left for the installation id", async () => {
    const target = testEndpoint(scratch("installation-full-endpoint"));
    const full = Effect.fail({ _tag: "StorageFull", store: "the record of connected assistants", limit: "volume" } as const);
    const services = Layer.mergeAll(Transport.layer, SessionTransport.native(1_000), layerActions.pipe(Layer.provideMerge(layerNoPlatform)), layerNoMirror, Logger.layer([]));
    const fiber = Effect.runFork(daemon(makeToolbox({ tools: [] }), full, target).pipe(Effect.provide(services)));
    closers.push(() => Effect.runPromise(Fiber.interrupt(fiber)));
    await until(() => listens(target), 10_000, "The start of the daemon");
    const refused = {
      code: -32602,
      message:
        "StorageFull (storage_full): A store could not grow to hold this change. The volume that holds the record of connected assistants has no free space. Free space on that volume; storage show lists the bytes of each store.",
      data: { code: "storage_full", nextAction: { kind: "ask_the_user" } },
    };
    expect(await answersTo(target, preface("mcp", "default", other))).toEqual([notFound, refused, refused, refused]);
  });

  test.each([
    ["a defect of the read", Effect.die(new RangeError("broken")), false],
    ["an error that nothing caught while the read runs", Effect.never, true],
  ] as const)("finds no engine after %s at the start, and the log has no line that every assistant is refused", async (_, read, breaks) => {
    const target = testEndpoint(scratch("installation-defect-endpoint"));
    const logs: string[] = [];
    const reading = Deferred.makeUnsafe<void>();
    const services = Layer.mergeAll(Transport.layer, SessionTransport.native(1_000), layerActions.pipe(Layer.provideMerge(layerNoPlatform)), layerNoMirror, Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]));
    const started = daemon(makeToolbox({ tools: [] }), Effect.andThen(Deferred.succeed(reading, undefined), read), target).pipe(Effect.provideService(Broken, breaks ? Deferred.await(reading) : Effect.never), Effect.provide(services));
    const exit = await Effect.runPromiseExit(Effect.timeoutOption(started, 10_000));
    expect({ ended: Exit.isFailure(exit), listens: await listens(target), refused: logs.filter((line) => line.includes("every assistant is refused")) }).toEqual({ ended: true, listens: false, refused: [] });
  });

  test("of OwnMCP's own test is served and leaves the last use of the profile as it was, and an assistant moves it", async () => {
    const root = scratch("installation-check-own-test");
    const { target, used } = await engineIn(root);
    const opening = preface("mcp", "default", installationAt(root));
    const tested = { answers: await answersTo(target, opening, servedRequests.replaceAll("ownmcp-e2e", ownTest)), used: await used() };
    await answersTo(target, opening, servedRequests);
    expect({ tested, used: await used() }).toEqual({ tested: { answers: [undefined, undefined, undefined], used: [] }, used: ["default"] });
  });

  test.each(["ownmcp-own-test", `${ownTest}0`, ownTest.slice(0, -1)])("of an assistant that calls itself %s moves the last use of its profile", async (name) => {
    const root = scratch("installation-check-own-name");
    const { target, used } = await engineIn(root);
    await answersTo(target, preface("mcp", "default", installationAt(root)), servedRequests.replaceAll("ownmcp-e2e", name));
    expect({ used: await used(), random: ownTest.length > "ownmcp-own-test".length + 30 }).toEqual({ used: ["default"], random: true });
  });

  test.each([
    ["a disconnected profile", { profiles: [{ id: "default", desktopControl: true }, { id: "work", desktopControl: true, disconnected: true }], chosen: { "codex-cli": "work" }, connected: { "codex-cli": [] } }, "AssistantDisconnected"],
    ["a profile that the connect makes", { profiles: [{ id: "default", desktopControl: true }] }, "No client profile is named work"],
  ])("that gets into %s during a connect ends with the connect that fails, and the next one is refused", async (_, stored, refusal) => {
    const where = rootIn("installation-check-meanwhile");
    prepareDirectory(where, definition("codex-cli"));
    const file = path.join(where.data, "profiles.json");
    fs.writeFileSync(file, JSON.stringify(stored));
    const target = testEndpoint(scratch("installation-meanwhile-endpoint"));
    servesFrom(target, where.data);
    const [opened, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const answers = () =>
      Effect.promise(async () => {
        opened.resolve();
        await release.promise;
        return false;
      });
    const profiles = layerProfiles(file).pipe(Layer.provide(layerNoPlatform));
    const services = Layer.mergeAll(Transport.layer, SessionTransport.native(1_000), layerActions.pipe(Layer.provideMerge(Layer.mergeAll(profiles, layerNoPlatform))), layerNoMirror, Logger.layer([]));
    const engine = Effect.scoped(
      Effect.flatMap(configuratorIn(where, { answers }), (configurator) =>
        daemon(makeToolbox({ tools: [] }), Effect.succeed(installationAt(where.data)), target).pipe(Effect.provide(services), Effect.provideService(ClientConfigurator, Effect.succeed(configurator))),
      ),
    );
    const fiber = Effect.runFork(engine);
    closers.push(() => Effect.runPromise(Fiber.interrupt(fiber)));
    await until(() => listens(target), 10_000, "The start of the daemon");
    const connecting = callAction(target, "client connect", { client: "codex-cli", profile: "work" }).then(() => "connected", (error: unknown) => String(error));
    await opened.promise;
    const session = await mcpAt(target, "work");
    const served = (await session.request("tools/list")).error === undefined;
    release.resolve();
    const outcome = await connecting;
    await within(session.ended, 10_000, "The end of the session");
    const next = await mcpAt(target, "work");
    const refused = (await next.request("tools/list")).error;
    next.close();
    expect({ served, failed: outcome !== "connected", refused }).toEqual({ served: true, failed: true, refused: expect.objectContaining({ message: expect.stringContaining(refusal) }) });
  });

  test("with the id that the engine read at its start is served, and an id written under the running engine is refused", async () => {
    const root = scratch("installation-check-served");
    const { target } = await engineIn(root);
    const opening = preface("mcp", "default", installationAt(root));
    fs.writeFileSync(installationFile(root), `${other}\n`);
    expect({ held: await answersTo(target, opening, servedRequests), written: await answersTo(target, preface("mcp", "default", other)) }).toEqual({ held: [undefined, undefined, undefined], written: refusedAnswers });
  });
});
