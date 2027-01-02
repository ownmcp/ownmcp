import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { DeviceAttempts } from "@ownmcp.dev/contracts/device-activity";
import { type Grant, GrantAccess, type GrantSave, type Level } from "@ownmcp.dev/contracts/grant";
import { type CurrentTool, listed as listedFor } from "@ownmcp.dev/core/grant";
import { actionCommands } from "@ownmcp.dev/actions/cli";
import { actions, clientList, type ClientProfile } from "@ownmcp.dev/actions/registry";
import { BunServices } from "@effect/platform-bun";
import { Command } from "effect/cli";
import type { Executor } from "@ownmcp.dev/core/executor";
import { fencePreface, newFenceToken, preface } from "@ownmcp.dev/protocol/interface";
import { Cause, Console, DateTime, Effect, Exit, Result, Schema, SubscriptionRef } from "effect";
import { type Environment, isolatedEnvironment, requestLines, run, scratch } from "../test/harness.ts";
import { lines, readyEndpoint } from "../test/engine-lines.ts";
import { forget, hear, heard, heardSoFar, within } from "../test/process-errors.ts";
import { installationAt, stdioIn } from "../test/stdio-arguments.ts";
import { actionOver, callAction, enrolled, grantOver, enrolmentOf, errorClassOf, fixtureSite, installationServedAt, integration, json, mcpAt, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint, testEngine } from "../test/platform-engine.ts";
import type { Enrolled } from "./accounts.ts";
import { controlFrames, controlTags } from "./control-link.ts";
import { type Endpoint, socketIn } from "./endpoint.ts";
import { type System, system } from "./system.ts";
import { connect, dial, Transport } from "./transport.ts";
import { callerOver } from "./rpc.ts";
import { noEdit } from "../test/grants.ts";
import { freshGrant, stdio } from "./profiles.ts";
import { endMarker } from "./session.ts";
import { currentUserSid } from "./windows/pipe.ts";

const profilesIn = Schema.decodeUnknownSync(Schema.toType(clientList.successSchema));

const children: Bun.Subprocess[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
  forget();
});

const endpointAt = (where: string): Endpoint => (process.platform === "win32" ? { kind: "pipe", path: where, owner: currentUserSid() } : socketIn(path.dirname(where)));

const dataOf: { readonly [S in System]: (env: Environment, where: string) => string } = {
  darwin: (_, where) => path.dirname(where),
  linux: (env) => path.join(env.HOME ?? "", ".local", "share", "dev.ownmcp.desktop"),
  win32: (env) => path.join(env.LOCALAPPDATA ?? "", "dev.ownmcp.desktop"),
};

const environment = (): Environment => ({ ...isolatedEnvironment(), LOCALAPPDATA: scratch("local-app-data") });

const daemon = async (env: Environment) => {
  const child = Bun.spawn([process.execPath, ...testEngine, "daemon", "--supervised"], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  children.push(child);
  void hear("engine", child.stderr);
  const next = lines(child.stdout);
  const where = await readyEndpoint(next);
  const writes: unknown[] = [];
  const reply = async (frame: object) => {
    void child.stdin.write(`${JSON.stringify(frame)}\n`);
    await child.stdin.flush();
  };
  void (async () => {
    for (let line = await next(); line !== undefined; line = await next()) {
      if (!line.startsWith("{")) continue;
      const request = JSON.parse(line) as { readonly method: string; readonly id?: unknown; readonly params?: unknown };
      if (request.method === "@effect/rpc/Ping") await reply({ jsonrpc: "2.0", method: "@effect/rpc/Pong" });
      if (request.method === "updates.show") await reply({ jsonrpc: "2.0", id: request.id, result: { enabled: true } });
      if (request.method === "autostart.show") await reply({ jsonrpc: "2.0", id: request.id, result: { enabled: false } });
      if (request.method === "autostart.set") {
        writes.push(request.params);
        await reply({ jsonrpc: "2.0", id: request.id, result: request.params });
      }
    }
  })();
  return {
    writes,
    store: path.join(dataOf[system](env, where), "profiles.json"),
    target: endpointAt(where),
    stop: async () => {
      child.kill("SIGTERM");
      await child.exited;
    },
  };
};

const daemonWith = async (env: Environment, profiles: readonly ClientProfile[]) => {
  const first = await daemon(env);
  await cli(env, ["client", "list"]);
  await first.stop();
  fs.mkdirSync(path.dirname(first.store), { recursive: true });
  fs.writeFileSync(first.store, JSON.stringify({ profiles }));
  return daemon(env);
};

const answerTo = async ({ target, store }: { readonly target: Endpoint; readonly store: string }, profile: string, request: object) => {
  const duplex = await within(Effect.runPromise(dial(target).pipe(Effect.provide(Transport.layer))));
  closers.push(async () => duplex.destroy());
  await duplex.write(preface("mcp", profile, installationAt(path.dirname(store))));
  await duplex.write(new TextEncoder().encode(`${JSON.stringify(request)}\n`));
  const reader = duplex.readable.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await within(reader.read());
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return JSON.parse(text.slice(0, text.indexOf("\n")));
};

const cli = async (env: Environment, args: readonly string[], stdin?: string) => {
  const child = Bun.spawn([process.execPath, ...testEngine, "cli", ...args, "--json"], { env, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  void hear("command", child.stderr);
  const [stdout, exitCode] = await within(Promise.all([new Response(child.stdout).text(), child.exited]));
  return { exitCode, output: stdout.trim() === "" ? undefined : JSON.parse(stdout) };
};

const tapped = async (env: Environment, name: string, profile: readonly string[] = []) => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [...testEngine, ...stdioIn(env), ...profile], env, stderr: "pipe" });
  if (transport.stderr instanceof Readable) void hear("shim", transport.stderr);
  const client = new Client({ name, version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  closers.push(() => client.close());
  const arrived: string[] = [];
  let sent = 0;
  const send = transport.send.bind(transport);
  transport.send = (message) => {
    sent += 1;
    return send(message);
  };
  await within(client.connect(transport));
  const deliver = transport.onmessage;
  transport.onmessage = (message) => {
    if ("method" in message) arrived.push(message.method);
    deliver?.(message);
  };
  return { client, arrived, sent: () => sent };
};

const mcp = async (env: Environment, name: string, profile: readonly string[] = []) => (await tapped(env, name, profile)).client;

const listed = async (client: Client) => (await within(client.listTools())).tools.map((tool) => tool.name).sort();

const eventually = async <A>(read: () => Promise<A>, wanted: A) => {
  const deadline = Date.now() + 10_000;
  let seen = await read();
  while (JSON.stringify(seen) !== JSON.stringify(wanted) && Date.now() < deadline) {
    await Bun.sleep(50);
    seen = await read();
  }
  return seen;
};

const idsOf = (output: unknown) => (output as { readonly profiles: readonly ClientProfile[] }).profiles.map(({ id }) => id);

const everyProfile = ["ownmcp_attempt_check", "ownmcp_attempt_list", "ownmcp_attempt_show", "ownmcp_event_read", "ownmcp_feed_snapshot"];

const listedWithDesktopControl = ["ownmcp_account_connect", "ownmcp_account_disconnect", "ownmcp_account_label", "ownmcp_account_list", "ownmcp_account_pause", "ownmcp_account_resume", "ownmcp_activity_list", "ownmcp_attempt_check", "ownmcp_attempt_list", "ownmcp_attempt_show", "ownmcp_client_list", "ownmcp_event_read", "ownmcp_feed_snapshot", "ownmcp_integration_list", "ownmcp_limit_set", "ownmcp_limit_show", "ownmcp_schedule_off", "ownmcp_schedule_set", "ownmcp_schedule_show", "ownmcp_schema", "ownmcp_settings_set", "ownmcp_settings_show", "ownmcp_status_show", "ownmcp_storage_reclaim", "ownmcp_storage_show"];

describe("client profiles", () => {
  test("a profile with desktop control off lists no desktop-control tool, refuses a call of one, keeps the command line working and keeps the switch across a restart", async () => {
    const env = environment();
    const { stop } = await daemon(env);
    const client = await mcp(env, "first-assistant", ["--client-profile", "default"]);
    const before = await listed(client);
    const off = await cli(env, ["client", "group", "--id", "default", "--desktopControl", "false"]);
    const after = await eventually(() => listed(client), everyProfile);
    const call = await within(client.callTool({ name: "ownmcp_status_show", arguments: {} }).then(() => "answered", (error: unknown) => String(error)));
    const status = await cli(env, ["status", "show"]);
    await stop();
    await daemon(env);
    const restarted = await listed(await mcp(env, "second-assistant"));
    expect({ before, off, after, call, status: status.exitCode, restarted }).toEqual({
      before: listedWithDesktopControl,
      off: { exitCode: 0, output: expect.objectContaining({ id: "default", desktopControl: false }) },
      after: everyProfile,
      call: expect.stringContaining("ownmcp_status_show"),
      status: 0,
      restarted: everyProfile,
    });
  });

  test("a second client of the profile that only listens gets the list change of client group, and a call by a cached name after the switch runs nothing", async () => {
    const env = environment();
    const engine = await daemon(env);
    const active = await mcp(env, "active-assistant");
    await listed(active);
    const idle = await tapped(env, "idle-assistant");
    await within(idle.client.listen({ toolsListChanged: true }));
    const sentBefore = idle.sent();
    const off = await cli(env, ["client", "group", "--id", "default", "--desktopControl", "false"]);
    const call = await within(active.callTool({ name: "ownmcp_settings_set", arguments: { autostart: true } }).then((result) => JSON.stringify(result), (error: unknown) => String(error)));
    const deadline = Date.now() + 10_000;
    while (!idle.arrived.includes("notifications/tools/list_changed") && Date.now() < deadline) await Bun.sleep(20);
    expect({ off: off.exitCode, call: call.includes("ownmcp_settings_set"), writes: engine.writes, changed: idle.arrived.includes("notifications/tools/list_changed"), sentWhileIdle: idle.sent() - sentBefore }, `${call}\n${heardSoFar()}`).toEqual({
      off: 0,
      call: true,
      writes: [],
      changed: true,
      sentWhileIdle: 0,
    });
  });

  test("settings show reports the group of a profile as available or blocked by group_off, and an MCP client reads only its own", async () => {
    const env = environment();
    await daemon(env);
    const client = await mcp(env, "reading-assistant");
    const effective = async () => (await cli(env, ["settings", "show", "--input", "-"], JSON.stringify({ effectiveFor: { _tag: "group", profile: "default" } }))).output;
    const viaMcp = (await within(client.callTool({ name: "ownmcp_settings_show", arguments: { effectiveFor: { _tag: "group" } } }))).structuredContent;
    const other = await within(client.callTool({ name: "ownmcp_settings_show", arguments: { effectiveFor: { _tag: "group", profile: "work" } } }));
    const before = await effective();
    await cli(env, ["client", "group", "--id", "default", "--desktopControl", "false"]);
    expect({ viaMcp, other: other.isError, before, after: await effective() }).toEqual({
      viaMcp: { autostart: false, updates: true, effective: { state: "available" } },
      other: true,
      before: { autostart: false, updates: true, effective: { state: "available" } },
      after: { autostart: false, updates: true, effective: { state: "blocked", source: "group_off" } },
    });
  });

  test("a command-line call acts as the owner and reads any profile, and an MCP call acts as its own profile", async () => {
    const env = environment();
    await daemonWith(env, [{ id: "default", desktopControl: true, recording: true }, { id: "work", desktopControl: false, recording: true }]);
    const client = await mcp(env, "acting-assistant");
    const work = { effectiveFor: { _tag: "group", profile: "work" } };
    const viaCli = (await cli(env, ["settings", "show", "--input", "-"], JSON.stringify(work))).output;
    const viaMcp = await within(client.callTool({ name: "ownmcp_settings_show", arguments: work }));
    expect({ viaCli, viaMcp: { isError: viaMcp.isError, ownProfileOnly: JSON.stringify(viaMcp.content).includes("An MCP client reads the group of its own profile only.") } }).toEqual({
      viaCli: { autostart: false, updates: true, effective: { state: "blocked", source: "group_off" } },
      viaMcp: { isError: true, ownProfileOnly: true },
    });
  });

  test("an assistant reads its own profile alone from client list, and the owner on the command line reads every profile", async () => {
    const env = environment();
    await daemonWith(env, [{ id: "default", desktopControl: true, recording: true }, { id: "work", label: "Work app", desktopControl: false, recording: true }]);
    const client = await mcp(env, "listing-assistant");
    const answer = await within(client.callTool({ name: "ownmcp_client_list", arguments: {} }));
    expect({ own: idsOf(answer.structuredContent), text: ["work", "Work app"].filter((name) => JSON.stringify(answer).includes(name)), owner: idsOf((await cli(env, ["client", "list"])).output) }).toEqual({
      own: ["default"],
      text: [],
      owner: ["default", "work"],
    });
  });

  test("an assistant whose profile is named local-user reads its own profile alone from client list", async () => {
    const env = environment();
    await daemonWith(env, [{ id: "default", desktopControl: true, recording: true }, { id: "local-user", desktopControl: true, recording: true }]);
    const client = await mcp(env, "named-assistant", ["--client-profile", "local-user"]);
    expect(idsOf((await within(client.callTool({ name: "ownmcp_client_list", arguments: {} }))).structuredContent)).toEqual(["local-user"]);
  });

  test("the shim opens a session for a second registered profile", async () => {
    const env = environment();
    await daemonWith(env, [{ id: "default", desktopControl: true, recording: true }, { id: "work", desktopControl: false, recording: true }]);
    expect(await listed(await mcp(env, "second-assistant", ["--client-profile", "work"]))).toEqual(everyProfile);
  });

  test("a refused profile, action or flag names the field of the input it came from", async () => {
    const env = environment();
    await daemon(env);
    const client = await mcp(env, "pointing-assistant");
    const pathsOf = (output: { readonly error?: { readonly paths?: unknown } } | undefined) => output?.error?.paths;
    const metaPaths = (result: { readonly _meta?: unknown }) => (result._meta as { readonly "ownmcp/error"?: { readonly details?: { readonly paths?: unknown } } } | undefined)?.["ownmcp/error"]?.details?.paths;
    expect({
      unknownProfile: pathsOf((await cli(env, ["settings", "show", "--input", "-"], JSON.stringify({ effectiveFor: { _tag: "group", profile: "nobody" } }))).output),
      ownProfileOnly: metaPaths(await within(client.callTool({ name: "ownmcp_settings_show", arguments: { effectiveFor: { _tag: "group", profile: "work" } } }))),
      unknownGroupTarget: pathsOf((await cli(env, ["client", "group", "--id", "nobody", "--desktopControl", "false"])).output),
      flagOutsideItsType: pathsOf((await cli(env, ["client", "group", "--id", "default", "--desktopControl", "maybe"])).output),
      unknownAction: metaPaths(await within(client.callTool({ name: "ownmcp_schema", arguments: { action: "nothing" } }))),
      malformedStdin: pathsOf((await cli(env, ["client", "group", "--input", "-"], "{")).output),
      mixedForms: pathsOf((await cli(env, ["client", "group", "--input", "-", "--id", "default"], "{}")).output),
    }).toEqual({
      unknownProfile: ["/effectiveFor/profile"],
      ownProfileOnly: ["/effectiveFor/profile"],
      unknownGroupTarget: ["/id"],
      flagOutsideItsType: ["/desktopControl"],
      unknownAction: ["/action"],
      malformedStdin: [],
      mixedForms: [],
    });
  });

  test("a store that cannot be read starts every profile with desktop control off", async () => {
    const env = environment();
    const first = await daemon(env);
    await cli(env, ["client", "list"]);
    await first.stop();
    fs.mkdirSync(path.dirname(first.store), { recursive: true });
    fs.writeFileSync(first.store, "{ not json");
    await daemon(env);
    expect((await cli(env, ["client", "list"])).output).toEqual({ profiles: [{ id: "default", desktopControl: false, recording: false }], registrations: [] });
  });

  test("no MCP client can change the switch of a profile", async () => {
    const env = environment();
    await daemon(env);
    const client = await mcp(env, "switching-assistant");
    const call = await within(client.callTool({ name: "ownmcp_client_group", arguments: { id: "default", desktopControl: false } }).then((result) => JSON.stringify(result), (error: unknown) => String(error)));
    expect({ listed: (await listed(client)).includes("ownmcp_client_group"), call: call.includes("ownmcp_client_group"), profiles: (await cli(env, ["client", "list"])).output.profiles.map(({ desktopControl }: { readonly desktopControl: boolean }) => desktopControl) }).toEqual({ listed: false, call: true, profiles: [true] });
  });

  test("an unknown profile gets the advice to connect again and no tool, through the shim and on a raw connection, and a profile outside the grammar fails before the connection", async () => {
    const env = environment();
    const engine = await daemon(env);
    const shimmed = async (profile: string) => {
      const { stdout, exitCode } = await run([process.execPath, ...testEngine, ...stdioIn(env, profile)], { env, stdin: requestLines(["server/discover"], ["initialize"], ["tools/list"]) });
      return { answers: stdout.split("\n").flatMap((line) => (line === "" ? [] : [JSON.parse(line)])), exitCode };
    };
    const refused = (id: number) => ({ jsonrpc: "2.0", id, error: { code: -32602, message: "No client profile is named nobody on this device. Run ownmcp client connect for this assistant again." } });
    const raw = await answerTo(engine, "nobody", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect({ unknown: await shimmed("nobody"), grammar: await shimmed("Claude"), raw, profiles: (await cli(env, ["client", "list"])).output }).toEqual({
      unknown: { answers: [{ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } }, refused(2), refused(3)], exitCode: 0 },
      grammar: { answers: [], exitCode: 2 },
      raw: refused(1),
      profiles: { profiles: [{ id: "default", desktopControl: true, recording: true }], registrations: [] },
    });
  });

  test("the name a client reports labels its profile with the time of use, and switching the group back on lists the tools again", async () => {
    const env = environment();
    await daemon(env);
    const client = await mcp(env, "labelled-assistant");
    await listed(client);
    const listing = await cli(env, ["client", "list"]);
    await cli(env, ["client", "group", "--id", "default", "--desktopControl", "false"]);
    await eventually(() => listed(client), everyProfile);
    await cli(env, ["client", "group", "--id", "default", "--desktopControl", "true"]);
    const again = await eventually(() => listed(client), listedWithDesktopControl);
    const [profile] = listing.output.profiles;
    expect({ label: profile.label, used: typeof profile.usedAt, again }).toEqual({ label: "labelled-assistant", used: "string", again: listedWithDesktopControl });
  });

  test("a request without a client name updates the time of use and keeps the label a client reported before", async () => {
    const env = environment();
    const engine = await daemon(env);
    const profileNow = async () => (await cli(env, ["client", "list"])).output.profiles[0];
    await answerTo(engine, "default", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const unnamed = await profileNow();
    const client = await mcp(env, "labelled-assistant");
    await listed(client);
    const named = await profileNow();
    await answerTo(engine, "default", { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const later = await profileNow();
    expect({ unnamed: [unnamed.label, typeof unnamed.usedAt], kept: later.label, moved: later.usedAt >= named.usedAt }).toEqual({ unnamed: [undefined, "string"], kept: "labelled-assistant", moved: true });
  });
});

describe("the platform tools of a client profile", () => {
  test("C8: the catalog follows the grant, keeps a write tool visible after a reduction to read, and a removed name reaches no handler", async () => {
    const root = scratch("platform-catalog");
    await seedAccounts(root);
    const site = fixtureSite();
    const { lease } = scriptedLease(() => Effect.succeed(site.executor));
    const target = testEndpoint(scratch("platform-endpoint"));
    const engine = runDaemon(platformAt(root).place, target, undefined, enrolmentOf(sourceWith([enrolled("a")]), lease));
    await engine.announced;
    const client = await mcpAt(target, "default");
    closers.push(async () => {
      client.close();
      await engine.stop();
    });
    const platform = async () => (await client.listed()).filter((name) => !name.startsWith("ownmcp_"));
    const granted = (selection: Grant["selection"], rules: Pick<Grant, "newTools" | "known"> = { newTools: "level", known: [] }) =>
      grantOver(target, { principal: { entry: "stdio", profile: "default" }, selection, ...rules, entries: [] }, ["a"]);
    const recipeTools = ["get_conversation", "list_conversation_details", "list_conversations", "list_messages", "post_message", "read_conversation", "read_receipt", "send_message", "send_transport", "whoami"];
    client.listen();
    const fresh = await platform();
    await granted({ kind: "namedAccounts" });
    const without = await eventually(platform, []);
    const quiet = client.changes();
    await granted({ kind: "allAccounts", defaultLevel: "readWrite" });
    const writable = await eventually(platform, recipeTools);
    const added = await eventually(async () => client.changes() > quiet, true);
    await granted({ kind: "allAccounts", defaultLevel: "read" });
    const readable = await eventually(platform, recipeTools);
    const write = await client.called("send_message", { account: "a", conversation: "c-1", text: "hi", intentId: "i-1" });
    const absent = await client.called("send_message", { account: "ghost", conversation: "c-1", text: "hi", intentId: "i-2" });
    const kept = client.changes();
    await granted({ kind: "allAccounts", defaultLevel: "readWrite" }, { newTools: "off", known: [] });
    await granted({ kind: "allAccounts", defaultLevel: "readWrite" }, { newTools: "off", known: recipeTools.filter((name) => name !== "whoami") });
    const removed = await eventually(platform, recipeTools.filter((name) => name !== "whoami"));
    const retired = await eventually(async () => client.changes() > kept, true);
    const hidden = await client.called("whoami", { account: "a" });
    expect({ fresh, without, writable, added, readable, write: errorClassOf(write), absent: errorClassOf(absent), removed, retired, hidden: hidden.error?.code, requests: site.requests() }).toEqual({
      fresh: recipeTools,
      without: [],
      writable: recipeTools,
      added: true,
      readable: recipeTools,
      write: "GrantDenied",
      absent: "GrantDenied",
      removed: recipeTools.filter((name) => name !== "whoami"),
      retired: true,
      hidden: -32602,
      requests: [],
    });
  });
  const servedWith = async (label: string, accounts: ReadonlyArray<Enrolled>, site = fixtureSite()) => {
    const root = scratch(label);
    await seedAccounts(root);
    const { lease } = scriptedLease(() => Effect.succeed(site.executor));
    const target = testEndpoint(scratch(`${label}-endpoint`));
    const source = sourceWith(accounts);
    const engine = runDaemon(platformAt(root).place, target, undefined, enrolmentOf(source, lease));
    await engine.announced;
    const client = await mcpAt(target, "default");
    closers.push(async () => {
      client.close();
      await engine.stop();
    });
    const grant = (selection: Grant["selection"], entries: Grant["entries"]) =>
      grantOver(target, { principal: { entry: "stdio", profile: "default" }, selection, newTools: "level", known: [], entries }, accounts.map(({ account }) => account));
    const outcome = (reply: Awaited<ReturnType<typeof client.called>>) => reply.error?.code ?? errorClassOf(reply) ?? "success";
    const send = async (account?: string) => outcome(await client.called("send_message", { ...(account === undefined ? {} : { account }), conversation: "c-1", text: "hi", intentId: `i-${account ?? "none"}` }));
    const sees = async () => (await client.listed()).includes("send_message");
    return { root, site, source, target, client, grant, send, sees, outcome };
  };

  test("the owner sees when an account last answered a profile: the first answer of every session moves the time, an empty one, one from the local store and a confirmed write too, and a connect, a list, an action of OwnMCP, a refused or failed read, a write without an answer and a second answer within a minute do not", async () => {
    const site = fixtureSite((request) => {
      if (request.operation === "sendMessage" && request.body?.includes("lost") === true) return json(202, { status: "accepted" });
      if (request.operation !== "getConversation" || !request.url.endsWith("/empty")) return undefined;
      return json(200, { account: request.account, conversation: { id: "empty", title: "Empty", messages: [] } });
    });
    const { target, client, outcome } = await servedWith("account-answers", [enrolled("a")], site);
    const answeredAt = async () => {
      const at = profilesIn(await callAction(target, "client list", {})).profiles[0]?.answeredAt;
      return at === undefined ? undefined : DateTime.toEpochMillis(at);
    };
    const conversation = async (reader: typeof client, id: string, account = "a") => outcome(await reader.called("get_conversation", { account, id }));
    const send = async (sender: typeof client, text: string) => outcome(await sender.called("send_message", { account: "a", conversation: "c-1", text, intentId: `i-${text}` }));
    await client.listed();
    const uncounted = { refused: await conversation(client, "c-1", "ghost"), failed: outcome(await client.called("list_conversations", { account: "a" })) === "success", lost: await send(client, "lost"), own: outcome(await client.called("ownmcp_client_list", {})), answeredAt: await answeredAt() };
    const empty = await conversation(client, "empty");
    const first = await answeredAt();
    await Bun.sleep(5);
    const second = await conversation(client, "c-1");
    const sameSession = await answeredAt();
    const requests = site.requests().length;
    const next = await mcpAt(target, "default");
    closers.push(async () => next.close());
    await next.listed();
    const listedAgain = await answeredAt();
    const local = await conversation(next, "c-1");
    const later = await answeredAt();
    const live = site.requests().length - requests;
    await Bun.sleep(5);
    const writer = await mcpAt(target, "default");
    closers.push(async () => writer.close());
    const written = await send(writer, "hi");
    const last = await answeredAt();
    const shown = JSON.stringify((await next.called("ownmcp_client_list", {})).result?.["structuredContent"]);
    expect({
      uncounted,
      answers: [empty, second, local, written],
      live,
      moved: [typeof first, sameSession === first, listedAgain === first, Number(later) > Number(first), Number(last) > Number(later)],
      assistant: [shown.includes("usedAt"), shown.includes("answeredAt")],
    }).toEqual({
      uncounted: { refused: "GrantDenied", failed: false, lost: "OutcomeUnknown", own: "success", answeredAt: undefined },
      answers: ["success", "success", "success", "success"],
      live: 0,
      moved: ["number", true, true, true, true],
      assistant: [true, false],
    });
  });

  test("a listed tool that no account may use publishes an account property that admits no value and refuses the call without a request", async () => {
    const { site, client, grant, send } = await servedWith("closed-account", [enrolled("a")]);
    const entry = (level: "none" | "readWrite") => [{ kind: "account" as const, account: "a", integration: "site", level, exceptions: [] }];
    await grant({ kind: "namedAccounts" }, entry("none"));
    const closed = await eventually(() => client.accountSchemaOf("send_message"), { not: {} });
    const refused = await send();
    await grant({ kind: "namedAccounts" }, entry("readWrite"));
    const open = await eventually(() => client.accountSchemaOf("send_message"), { type: "string" });
    expect({ closed, refused, open, mutations: site.mutations() }).toEqual({ closed: { not: {} }, refused: "GrantDenied", open: { type: "string" }, mutations: 0 });
  });

  test("a fresh profile without accounts gets the tools of its first account in the running session and sends through it", async () => {
    const { site, source, client, send, sees } = await servedWith("first-account", []);
    client.listen();
    const before = await sees();
    const quiet = client.changes();
    await Effect.runPromise(SubscriptionRef.set(source, [enrolled("a")]));
    const after = await eventually(sees, true);
    const noticed = client.changes() > quiet;
    expect({ before, after, noticed, call: await send("a"), mutations: site.mutations() }).toEqual({ before: false, after: true, noticed: true, call: "success", mutations: 1 });
  });

  test("a grant for an account that leaves and returns reaches the running session with a notice, and the call through it succeeds", async () => {
    const { site, source, client, grant, send, sees } = await servedWith("returning-account", [enrolled("a"), enrolled("b")]);
    client.listen();
    await grant({ kind: "namedAccounts" }, [{ kind: "account", account: "b", integration: "site", level: "readWrite", exceptions: [] }]);
    const present = client.changes();
    await Effect.runPromise(SubscriptionRef.set(source, [enrolled("a")]));
    const hidden = await eventually(sees, false);
    const withdrawn = await eventually(async () => client.changes() > present, true);
    const quiet = client.changes();
    await Effect.runPromise(SubscriptionRef.set(source, [enrolled("a"), enrolled("b")]));
    const visible = await eventually(sees, true);
    const noticed = await eventually(async () => client.changes() > quiet, true);
    expect({ hidden, withdrawn, visible, noticed, call: await send("b"), mutations: site.mutations() }).toEqual({ hidden: false, withdrawn: true, visible: true, noticed: true, call: "success", mutations: 1 });
  });

  test("removing the last account withdraws its tools from the running session with a notice and from a new session", async () => {
    const { site, source, target, client, sees, outcome } = await servedWith("last-account", [enrolled("a")]);
    client.listen();
    const before = await eventually(sees, true);
    const quiet = client.changes();
    await Effect.runPromise(SubscriptionRef.set(source, []));
    const after = await eventually(sees, false);
    const noticed = await eventually(async () => client.changes() > quiet, true);
    const running = outcome(await client.called("send_message", { account: "a", conversation: "c-1", text: "hi", intentId: "i-1" }));
    const fresh = await mcpAt(target, "default");
    closers.push(async () => fresh.close());
    const listedFresh = (await fresh.listed()).includes("send_message");
    const freshCall = outcome(await fresh.called("send_message", { account: "a", conversation: "c-1", text: "hi", intentId: "i-2" }));
    expect({ before, after, noticed, running, listedFresh, freshCall, requests: site.requests() }).toEqual({ before: true, after: false, noticed: true, running: -32602, listedFresh: false, freshCall: -32602, requests: [] });
  });

  test("a paused account outside the grant gets GrantDenied on a tool that no account may use, and no request reaches the provider", async () => {
    const { site, client, grant, send } = await servedWith("paused-outside", [enrolled("a"), enrolled("b", true)]);
    await grant({ kind: "namedAccounts" }, [{ kind: "account", account: "a", integration: "site", level: "none", exceptions: [] }]);
    const closed = await eventually(() => client.accountSchemaOf("send_message"), { not: {} });
    expect({ closed, paused: await send("b"), requests: site.requests() }).toEqual({ closed: { not: {} }, paused: "GrantDenied", requests: [] });
  });

  test("a paused account in the grant gets GrantDenied where its level blocks the tool and AccountPaused where its level allows it, with no request to the provider", async () => {
    const { site, client, grant, send } = await servedWith("paused-inside", [enrolled("a", true), enrolled("b", true)]);
    const entry = (account: string, level: "none" | "readWrite") => ({ kind: "account" as const, account, integration: "site", level, exceptions: [] });
    await grant({ kind: "namedAccounts" }, [entry("a", "none"), entry("b", "readWrite")]);
    const listed = await eventually(async () => (await client.listed()).includes("send_message"), true);
    expect({ listed, blocked: await send("a"), allowed: await send("b"), requests: site.requests() }).toEqual({ listed: true, blocked: "GrantDenied", allowed: "AccountPaused", requests: [] });
  });

  test("C15: a grant change waits for a platform write that the executor holds", async () => {
    const root = scratch("platform-gate");
    await seedAccounts(root);
    const site = fixtureSite();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const executor: Executor = {
      ...site.executor,
      write: (request) =>
        Effect.andThen(
          Effect.promise(async () => {
            if (request.operation !== "sendMessage") return;
            entered.resolve();
            await release.promise;
          }),
          site.executor.write(request),
        ),
    };
    const { lease } = scriptedLease(() => Effect.succeed(executor));
    const target = testEndpoint(scratch("platform-gate-endpoint"));
    const engine = runDaemon(platformAt(root).place, target, undefined, enrolmentOf(sourceWith([enrolled("a")]), lease));
    await engine.announced;
    const client = await mcpAt(target, "default");
    closers.push(async () => {
      release.resolve();
      client.close();
      await engine.stop();
    });
    const granted = (defaultLevel: "read" | "readWrite") => grantOver(target, { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel }, newTools: "level", known: [], entries: [] }, ["a"]);
    await granted("readWrite");
    const sent = client.called("send_message", { account: "a", conversation: "c-1", text: "hi", intentId: "i-1" });
    await entered.promise;
    const grantChanges = async () => Schema.decodeUnknownSync(Schema.toType(DeviceAttempts))(await callAction(target, "activity device", {})).attempts.filter(({ action }) => action === "client grant").length;
    const before = await grantChanges();
    let returned = false;
    const reduced = granted("read").then(() => {
      returned = true;
    });
    while ((await grantChanges()) === before) await Bun.sleep(20);
    await callAction(target, "client group", { id: "default", desktopControl: true });
    const whileHeld = returned;
    release.resolve();
    const reply = await sent;
    await reduced;
    expect({ whileHeld, afterRelease: returned, reply: errorClassOf(reply), mutations: site.mutations() }).toEqual({ whileHeld: false, afterRelease: true, reply: "OutcomeUnknown", mutations: 1 });
  });

  test("a client undo waits for the write at the site, sends no call that waits, ends the session, refuses the next one and leaves the other assistant", async () => {
    const root = scratch("undo-running");
    await seedAccounts(root);
    const both = ["default", "claude-code"];
    fs.writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: both.map((id) => ({ id, desktopControl: true })), grants: both.map((id) => freshGrant(stdio(id))) }));
    const site = fixtureSite();
    const [atSite, release, waiting, resume] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let writes = 0;
    const executor: Executor = {
      ...site.executor,
      write: (request) =>
        Effect.tap(site.executor.write(request), () =>
          Effect.promise(async () => {
            if (request.operation !== "sendMessage" || ++writes > 1) return;
            atSite.resolve();
            await release.promise;
          }),
        ),
    };
    let leases = 0;
    const { lease } = scriptedLease(() =>
      Effect.promise(async () => {
        if (++leases === 1) return executor;
        if (leases === 3) waiting.resolve();
        await resume.promise;
        return executor;
      }),
    );
    const target = testEndpoint(scratch("undo-running-endpoint"));
    const engine = runDaemon(platformAt(root).place, target, undefined, enrolmentOf(sourceWith([enrolled("a")]), lease));
    await engine.announced;
    const assistant = await mcpAt(target, "claude-code");
    const other = await mcpAt(target, "default");
    closers.push(async () => {
      release.resolve();
      resume.resolve();
      assistant.close();
      other.close();
      await engine.stop();
    });
    const outcome = (reply: Awaited<ReturnType<typeof other.called>>) => reply.error?.code ?? errorClassOf(reply) ?? "success";
    const message = (intentId: string) => ({ account: "a", conversation: "c-1", text: "hi", intentId });
    const writing = assistant.called("send_message", message("i-1"));
    await atSite.promise;
    const answerTo = (call: ReturnType<typeof assistant.called>) => Promise.race([call.then(outcome), assistant.ended.then(() => "session ended")]);
    const waits = Promise.all([answerTo(assistant.called("whoami", { account: "a" })), answerTo(assistant.called("send_message", message("i-3")))]);
    await waiting.promise;
    let returned = false;
    const undone = callAction(target, "client undo", { client: "claude-code" }).then(() => {
      returned = true;
    });
    const begun = async () => Schema.decodeUnknownSync(Schema.toType(DeviceAttempts))(await callAction(target, "activity device", {})).attempts.some(({ action }) => action === "client undo");
    while (!(await begun())) await Bun.sleep(20);
    for (let round = 0; round < 3; round += 1) await callAction(target, "client undo", { client: "codex-cli" });
    const whileSent = returned;
    release.resolve();
    await answerTo(writing);
    for (let round = 0; round < 3; round += 1) await callAction(target, "client undo", { client: "codex-cli" });
    const whileBrowserStarts = returned;
    resume.resolve();
    await undone;
    const waited = await waits;
    await within(assistant.ended);
    const requests = site.requests();
    const next = await mcpAt(target, "claude-code");
    await Bun.sleep(200);
    const refusal = (await next.request("tools/list")).error;
    next.close();
    const refused = expect.stringMatching(/^(GrantDenied|session ended)$/u);
    expect({ whileSent, whileBrowserStarts, waited, requests, refusal, other: outcome(await other.called("send_message", message("i-2"))), mutations: site.mutations() }).toEqual({
      whileSent: false,
      whileBrowserStarts: false,
      waited: [refused, refused],
      requests: ["liveConversation", "composeToken", "sendMessage"],
      refusal: expect.objectContaining({ message: expect.stringMatching(/^AssistantDisconnected \(assistant_disconnected\): The user disconnected this assistant from OwnMCP(?!.*client connect)/su) }),
      other: "success",
      mutations: 2,
    });
  });

  test("a client undo names the last byte of the data link on the control link, and leaves that link to the shim", async () => {
    const root = scratch("undo-marker");
    await seedAccounts(root);
    fs.writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "claude-code", desktopControl: true }], grants: [freshGrant(stdio("claude-code"))] }));
    const target = testEndpoint(scratch("undo-marker-endpoint"));
    const engine = runDaemon(platformAt(root).place, target);
    closers.push(async () => void (await engine.stop()));
    await engine.announced;
    const token = newFenceToken();
    const linked = async (first: Uint8Array) => {
      const duplex = await within(Effect.runPromise(dial(target).pipe(Effect.provide(Transport.layer))));
      closers.unshift(async () => duplex.destroy());
      await duplex.write(first);
      return duplex;
    };
    const control = await linked(fencePreface(token));
    const data = await linked(preface("mcp", "claude-code", installationServedAt(target), token));
    await data.write(new TextEncoder().encode(requestLines(["server/discover"], ["tools/list"])));
    let received = 0;
    const answered = Promise.withResolvers<void>();
    const ended = (async () => {
      for await (const chunk of data.readable) {
        const end = chunk.indexOf(endMarker);
        received += end === -1 ? chunk.length : end;
        answered.resolve();
        if (end !== -1) return;
      }
    })().catch(() => undefined);
    await within(answered.promise);
    const frames = controlFrames(control.readable);
    expect((await within(frames.next())).value).toEqual({ tag: controlTags.paired, byte: 0 });
    const marker = frames.next();
    const undoing = callAction(target, "client undo", { client: "claude-code" });
    await within(ended);
    const seen = await within(marker);
    const closed = await Promise.race([frames.next().then(() => "closed"), Bun.sleep(200).then(() => "open")]);
    control.destroy();
    expect({ marker: seen.value, closed, undone: await within(undoing) }).toEqual({ marker: { tag: controlTags.marker, byte: received }, closed: "open", undone: expect.not.objectContaining({ unconfirmed: expect.anything() }) });
  });

  test("no device action of an assistant starts after the answer of its undo, however many wait", async () => {
    const root = scratch("undo-actions");
    fs.writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: ["default", "claude-code"].map((id) => ({ id, desktopControl: true })), grants: [freshGrant(stdio("claude-code"))] }));
    const target = testEndpoint(scratch("undo-actions-endpoint"));
    const engine = runDaemon(platformAt(root).place, target);
    await engine.announced;
    const assistant = await mcpAt(target, "claude-code");
    closers.push(async () => {
      assistant.close();
      await engine.stop();
    });
    const begun = async () => Schema.decodeUnknownSync(Schema.toType(DeviceAttempts))(await callAction(target, "activity device", {})).attempts.filter(({ by }) => by.kind === "assistant");
    for (let call = 0; call < 1_000; call += 1) void assistant.called("ownmcp_account_pause", { account: "nobody" });
    while ((await begun()).length === 0) await Bun.sleep(5);
    await callAction(target, "client undo", { client: "claude-code" });
    const answeredAt = Date.now();
    await within(assistant.ended);
    expect((await begun()).filter(({ at }) => DateTime.toEpochMillis(at) > answeredAt)).toEqual([]);
  });

  const principal: Grant["principal"] = { entry: "stdio", profile: "default" };
  const resource = (account: string) => ({ kind: "account" as const, account, integration });
  const entryOf = (account: string, level: Level, exceptions: ReadonlyArray<string> = []) => ({ ...resource(account), level, exceptions });
  const decodeAccess = Schema.decodeUnknownSync(GrantAccess);
  const accessAt = async (target: Endpoint) => decodeAccess(await callAction(target, "client access", { principal }));
  const saveAt = async (target: Endpoint, request: GrantSave) => decodeAccess(await callAction(target, "client grant", request));
  const joined = (source: ReturnType<typeof sourceWith>, ...accounts: ReadonlyArray<string>) => Effect.runPromise(SubscriptionRef.set(source, accounts.map((account) => enrolled(account))));
  const commandLine = (target: Endpoint, args: ReadonlyArray<string>) => {
    const call = (name: string, input: unknown) =>
      Effect.scoped(
        Effect.gen(function* () {
          const duplex = yield* connect(target);
          if (duplex === "absent") return yield* Effect.die(new Error("The daemon does not listen."));
          return yield* (yield* callerOver(duplex, actions))(name, input);
        }),
      );
    const program = Command.runWith(Command.make("ownmcp").pipe(Command.withSubcommands(actionCommands(actions, call))), { version: "0.0.0" })(args);
    const quiet: Console.Console = { ...globalThis.console, log: () => undefined, error: () => undefined };
    return Effect.runPromiseExit(program.pipe(Effect.provideService(Console.Console, quiet), Effect.provide(BunServices.layer)));
  };
  const inputFile = (label: string, input: object) => {
    const file = path.join(scratch(label), "input.json");
    fs.writeFileSync(file, JSON.stringify(input));
    return file;
  };
  const refusalOf = (exit: Exit.Exit<unknown, unknown>) => {
    if (Exit.isSuccess(exit)) return "saved";
    const failure = Cause.squash(exit.cause);
    return typeof failure === "object" && failure !== null && "error" in failure ? failure.error : failure;
  };

  test("K2: a new write accepted on one account under new tools off stays off on an untouched entry and on an account that joined during the draft, and reaches an account that joins after the Save", async () => {
    const { site, source, target, send } = await servedWith("first-acceptance", [enrolled("a"), enrolled("b")]);
    const base = { principal, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, entries: [entryOf("b", "readWrite")] } as const;
    await grantOver(target, { ...base, newTools: "off", known: [] });
    const switched = await accessAt(target);
    await saveAt(target, { grant: { ...base, newTools: "off", known: switched.grant.known.filter((name) => name !== "send_message") }, expectedRevision: switched.revision, edit: noEdit });
    const draft = await accessAt(target);
    await joined(source, "a", "b", "c");
    await saveAt(target, { grant: { ...draft.grant, known: [...draft.grant.known, "send_message"] }, expectedRevision: draft.revision, edit: { accepted: [{ resource: resource("a"), names: ["send_message"] }], removed: [] } });
    await joined(source, "a", "b", "c", "d");
    expect({ a: await send("a"), b: await send("b"), c: await send("c"), d: await send("d"), mutations: site.mutations() }).toEqual({ a: "success", b: "GrantDenied", c: "GrantDenied", d: "success", mutations: 2 });
  });

  test("K2: switching new tools to off with an empty edit keeps both accounts sending and hides a write the recipe adds later", async () => {
    const { site, target, send } = await servedWith("tools-off", [enrolled("a"), enrolled("b")]);
    const fresh = await accessAt(target);
    const { grant } = await saveAt(target, { grant: { ...fresh.grant, newTools: "off", known: [] }, expectedRevision: fresh.revision, edit: noEdit });
    const later: CurrentTool = { name: "send_voice_note", effect: "write", integration };
    expect({ a: await send("a"), b: await send("b"), later: listedFor(grant, [resource("a"), resource("b")], [later]), mutations: site.mutations() }).toEqual({ a: "success", b: "success", later: [], mutations: 2 });
  });

  test("K2: the command line moves all accounts to named accounts and removes one, and an account that joined during the edit keeps its level", async () => {
    const { site, source, target, send } = await servedWith("removal", [enrolled("a"), enrolled("b")]);
    const draft = await accessAt(target);
    await joined(source, "a", "b", "c");
    const file = inputFile("removal-input", { grant: { ...draft.grant, selection: { kind: "namedAccounts" } }, expectedRevision: draft.revision, edit: { accepted: [], removed: [resource("a")] } });
    const saved = refusalOf(await commandLine(target, ["client", "grant", "--input", file, "--json"]));
    expect({ saved, a: await send("a"), b: await send("b"), c: await send("c"), mutations: site.mutations() }).toEqual({ saved: "saved", a: "GrantDenied", b: "success", c: "success", mutations: 2 });
  });

  test("K2: named accounts to all accounts through the New accounts level keeps a current account outside the selection without access and gives a later account that level", async () => {
    const { site, source, target, send } = await servedWith("named-to-all", [enrolled("a"), enrolled("b")]);
    await grantOver(target, { principal, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [entryOf("a", "readWrite")] }, ["b"]);
    const draft = await accessAt(target);
    await saveAt(target, { grant: { ...draft.grant, selection: { kind: "allAccounts", defaultLevel: "readWrite" } }, expectedRevision: draft.revision, edit: noEdit });
    await joined(source, "a", "b", "d");
    expect({ a: await send("a"), b: await send("b"), d: await send("d"), mutations: site.mutations() }).toEqual({ a: "success", b: "GrantDenied", d: "success", mutations: 2 });
  });

  test("K2: a command-line client grant between client access and the app's Save refuses the Save with SettingsConflict, and the file keeps the command-line grant", async () => {
    const { root, target } = await servedWith("conflict", [enrolled("a")]);
    const app = await accessAt(target);
    const fromCli: Grant = { ...app.grant, entries: [entryOf("a", "read")] };
    const cliRead = await accessAt(target);
    const cli = refusalOf(await commandLine(target, ["client", "grant", "--input", inputFile("conflict-input", { grant: fromCli, expectedRevision: cliRead.revision, edit: noEdit }), "--json"]));
    const refused = await actionOver(target, "client grant", { grant: { ...app.grant, entries: [entryOf("a", "none")] }, expectedRevision: app.revision, edit: noEdit });
    const file = path.join(root, "profiles.json");
    const stored = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).grants.find((grant: Grant) => grant.principal.entry === "stdio" && grant.principal.profile === "default") : "absent";
    expect({ cli, refused: Result.isFailure(refused) ? refused.failure : "saved", stored }).toEqual({ cli: "saved", refused: { _tag: "SettingsConflict", read: "client access" }, stored: fromCli });
  });

  test("K2: a Save without expectedRevision fails InputInvalid at that field with the client access read, not SettingsConflict", async () => {
    const { target } = await servedWith("no-revision", [enrolled("a")]);
    const { grant } = await accessAt(target);
    const refused = refusalOf(await commandLine(target, ["client", "grant", "--input", inputFile("no-revision-input", { grant, edit: noEdit }), "--json"]));
    expect(refused).toMatchObject({ _tag: "InputInvalid", paths: ["/expectedRevision"], read: "client access" });
  });

  test("K2: a Save with two entries for one account or one connection fails InputInvalid at the entries and leaves the grant as saved", async () => {
    const { root, target } = await servedWith("two-entries", [enrolled("a")]);
    const fresh = await accessAt(target);
    const saved = await saveAt(target, { grant: { ...fresh.grant, entries: [entryOf("a", "read", ["send_message"])] }, expectedRevision: fresh.revision, edit: noEdit });
    const file = path.join(root, "profiles.json");
    const before = fs.readFileSync(file, "utf8");
    const onConnection = { kind: "connection", connection: "c", integration, level: "read", exceptions: [] } as const;
    const refused = async (entries: Grant["entries"]) => {
      const answer = await actionOver(target, "client grant", { grant: { ...saved.grant, entries }, expectedRevision: saved.revision, edit: noEdit });
      return Result.isFailure(answer) ? answer.failure : "saved";
    };
    const answers = [await refused([entryOf("a", "read"), entryOf("a", "readWrite")]), await refused([onConnection, { ...onConnection, level: "readWrite" }])];
    const refusal = () => ({ _tag: "InputInvalid", paths: ["/grant/entries"] });
    expect({ answers, access: await accessAt(target), file: fs.readFileSync(file, "utf8") }).toMatchObject({ answers: [refusal(), refusal()], access: saved, file: before });
  });

  const removing = async (label: string, defaults: { readonly before: Level; readonly after: Level }) => {
    const { source, target, send } = await servedWith(label, [enrolled("a"), enrolled("b")]);
    const fresh = await accessAt(target);
    const levelled = await saveAt(target, { grant: { ...fresh.grant, selection: { kind: "allAccounts", defaultLevel: defaults.before }, entries: [entryOf("a", defaults.before), entryOf("b", defaults.before)] }, expectedRevision: fresh.revision, edit: noEdit });
    const request = { grant: { ...levelled.grant, selection: { kind: "allAccounts", defaultLevel: defaults.after }, entries: [] }, expectedRevision: levelled.revision, edit: { accepted: [], removed: [resource("a")] } };
    const cli = refusalOf(await commandLine(target, ["client", "grant", "--input", inputFile(`${label}-input`, request), "--json"]));
    await joined(source, "a", "b", "d");
    const { grant } = await accessAt(target);
    return { cli, selection: grant.selection, entries: grant.entries, a: await send("a"), d: await send("d") };
  };

  test("K2: removing an account from all accounts on the command line saves named accounts, keeps the other account's level and leaves a later account out", async () => {
    expect(await removing("removal-same-default", { before: "readWrite", after: "readWrite" })).toEqual({ cli: "saved", selection: { kind: "namedAccounts" }, entries: [entryOf("b", "readWrite")], a: "GrantDenied", d: "GrantDenied" });
  });

  test("K2: removing an account while the default rises from Read only to Read and write gives it no write and keeps the other account at Read only", async () => {
    expect(await removing("removal-rising-default", { before: "read", after: "readWrite" })).toEqual({ cli: "saved", selection: { kind: "namedAccounts" }, entries: [entryOf("b", "read")], a: "GrantDenied", d: "GrantDenied" });
  });

  test("K2: switching new tools to off keeps a saved exception that the payload leaves out", async () => {
    const { target, send } = await servedWith("off-keeps-exception", [enrolled("a"), enrolled("b")]);
    const fresh = await accessAt(target);
    const excepted = await saveAt(target, { grant: { ...fresh.grant, entries: [entryOf("a", "readWrite", ["send_message"])] }, expectedRevision: fresh.revision, edit: noEdit });
    const { grant } = await saveAt(target, { grant: { ...excepted.grant, newTools: "off", entries: [entryOf("a", "readWrite")] }, expectedRevision: excepted.revision, edit: noEdit });
    expect({ entries: grant.entries, a: await send("a"), b: await send("b") }).toEqual({ entries: [entryOf("a", "readWrite", ["send_message"])], a: "GrantDenied", b: "success" });
  });

  test("K2: a first acceptance stays off on the entry of an account absent at the Save, and that account cannot send after it returns", async () => {
    const { source, target, send } = await servedWith("absent-at-acceptance", [enrolled("a"), enrolled("b")]);
    const base = { principal, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, entries: [entryOf("b", "readWrite")] } as const;
    await grantOver(target, { ...base, newTools: "off", known: [] });
    const switched = await accessAt(target);
    const draft = await saveAt(target, { grant: { ...base, newTools: "off", known: switched.grant.known.filter((name) => name !== "send_message") }, expectedRevision: switched.revision, edit: noEdit });
    await joined(source, "a");
    const { grant } = await saveAt(target, { grant: { ...draft.grant, known: [...draft.grant.known, "send_message"] }, expectedRevision: draft.revision, edit: { accepted: [{ resource: resource("a"), names: ["send_message"] }], removed: [] } });
    await joined(source, "a", "b");
    expect({ b: grant.entries.find((entry) => entry.kind === "account" && entry.account === "b"), sent: { a: await send("a"), b: await send("b") } }).toEqual({ b: entryOf("b", "readWrite", ["send_message"]), sent: { a: "success", b: "GrantDenied" } });
  });

  test("K2: a Save over the RPC socket without expectedRevision gets a typed InputInvalid at that field and leaves the grant as saved", async () => {
    const { target } = await servedWith("wire-revision", [enrolled("a")]);
    const { grant, revision } = await accessAt(target);
    const duplex = await Effect.runPromise(connect(target));
    if (duplex === "absent") throw new Error("The daemon does not listen.");
    closers.push(async () => duplex.destroy());
    const frame = { _tag: "Request", id: "1", tag: "client grant", payload: { grant, edit: noEdit }, headers: [] };
    await duplex.write(new Uint8Array([...preface("rpc"), ...new TextEncoder().encode(`${JSON.stringify(frame)}\n`)]));
    const reader = duplex.readable.getReader();
    const decoder = new TextDecoder();
    let held = "";
    const exit = async (): Promise<unknown> => {
      for (;;) {
        const line = held.split("\n").find((text) => text.includes('"requestId":"1"'));
        if (line !== undefined) return JSON.parse(line).exit;
        const { value, done } = await reader.read();
        if (done) throw new Error("The engine closed the RPC socket without an answer.");
        held += decoder.decode(value, { stream: true });
      }
    };
    expect({ exit: await within(exit(), 5_000), revision: (await accessAt(target)).revision }).toMatchObject({
      exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "InputInvalid", paths: ["/expectedRevision"], read: "client access" } }] },
      revision,
    });
  });

  const switchedOff = async (label: string, level: "read" | "readWrite") => {
    const { target, send, client, outcome } = await servedWith(label, [enrolled("a"), enrolled("b")]);
    const fresh = await accessAt(target);
    const excepted = await saveAt(target, { grant: { ...fresh.grant, selection: { kind: "allAccounts", defaultLevel: level }, entries: [entryOf("a", "readWrite", ["send_message"])] }, expectedRevision: fresh.revision, edit: noEdit });
    const request = { grant: { ...excepted.grant, newTools: "off", entries: [] }, expectedRevision: excepted.revision, edit: noEdit };
    const cli = refusalOf(await commandLine(target, ["client", "grant", "--input", inputFile(`${label}-input`, request), "--json"]));
    const { grant } = await accessAt(target);
    return { cli, entries: grant.entries, send: await send("a"), read: outcome(await client.called("whoami", { account: "a" })) };
  };

  test("K2: switching new tools to off without the entry of an account under all accounts keeps its saved exception", async () => {
    expect(await switchedOff("off-omitted-entry", "readWrite")).toEqual({ cli: "saved", entries: [entryOf("a", "readWrite", ["send_message"])], send: "GrantDenied", read: "success" });
  });

  test("K2: switching new tools to off without the entry of an account gives it the payload's Read only with its saved exception", async () => {
    expect(await switchedOff("off-omitted-read", "read")).toEqual({ cli: "saved", entries: [entryOf("a", "read", ["send_message"])], send: "GrantDenied", read: "success" });
  });

  test("K2: switching to off together with a lower default gives the same grant as the app's two Saves, and the filled account keeps its saved level and exception", async () => {
    const saved = (target: Endpoint) => accessAt(target).then((fresh) => saveAt(target, { grant: { ...fresh.grant, entries: [entryOf("a", "readWrite", ["whoami"])] }, expectedRevision: fresh.revision, edit: noEdit }));
    const lowered = { kind: "allAccounts", defaultLevel: "read" } as const;
    const outcomeOf = async (served: Awaited<ReturnType<typeof servedWith>>) => {
      const { grant } = await accessAt(served.target);
      return { a: grant.entries.find((entry) => entry.kind === "account" && entry.account === "a"), whoami: served.outcome(await served.client.called("whoami", { account: "a" })), grant };
    };
    const combined = await servedWith("off-with-default", [enrolled("a"), enrolled("b")]);
    const once = await saved(combined.target);
    await saveAt(combined.target, { grant: { ...once.grant, selection: lowered, newTools: "off", entries: [] }, expectedRevision: once.revision, edit: noEdit });
    const stepwise = await servedWith("off-after-default", [enrolled("a"), enrolled("b")]);
    const first = await saved(stepwise.target);
    await saveAt(stepwise.target, { grant: { ...first.grant, selection: lowered, entries: [] }, expectedRevision: first.revision, edit: noEdit });
    const read = await accessAt(stepwise.target);
    await saveAt(stepwise.target, { grant: { ...read.grant, newTools: "off" }, expectedRevision: read.revision, edit: noEdit });
    const [one, two] = [await outcomeOf(combined), await outcomeOf(stepwise)];
    expect({ a: one.a, whoami: one.whoami, same: two.grant }).toEqual({ a: entryOf("a", "readWrite", ["whoami"]), whoami: "GrantDenied", same: one.grant });
    expect({ a: two.a, whoami: two.whoami }).toEqual({ a: entryOf("a", "readWrite", ["whoami"]), whoami: "GrantDenied" });
  });
});
