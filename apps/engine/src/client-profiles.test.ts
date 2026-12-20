import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Grant } from "@ownmcp/contracts/grant";
import type { Executor } from "@ownmcp/core/executor";
import { preface } from "@ownmcp/protocol/interface";
import { Effect, SubscriptionRef } from "effect";
import { type Environment, isolatedEnvironment, scratch } from "../test/harness.ts";
import { callAction, enrolled, enrolmentOf, errorClassOf, fixtureSite, mcpAt, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint } from "../test/platform-engine.ts";
import type { Enrolled } from "./accounts.ts";
import { type Endpoint, socketIn } from "./endpoint.ts";
import { type System, system } from "./system.ts";
import { dial, Transport } from "./transport.ts";
import { currentUserSid } from "./windows/pipe.ts";

const entry = path.join(import.meta.dir, "main.ts");

const within = <A>(promise: Promise<A>, ms = 30_000) => Promise.race([promise, Bun.sleep(ms).then(() => Promise.reject(new Error(`No answer within ${ms} ms.`)))]);

const children: Bun.Subprocess[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
});

const endpointAt = (where: string): Endpoint => (process.platform === "win32" ? { kind: "pipe", path: where, owner: currentUserSid() } : socketIn(path.dirname(where)));

const dataOf: { readonly [S in System]: (env: Environment, where: string) => string } = {
  darwin: (_, where) => path.dirname(where),
  linux: (env) => path.join(env.HOME ?? "", ".local", "share", "dev.ownmcp.desktop"),
  win32: (env) => path.join(env.LOCALAPPDATA ?? "", "dev.ownmcp.desktop"),
};

const environment = (): Environment => ({ ...isolatedEnvironment(), LOCALAPPDATA: scratch("local-app-data") });

const daemon = async (env: Environment) => {
  const child = Bun.spawn([process.execPath, entry, "daemon", "--supervised"], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  children.push(child);
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let held = "";
  const next = async () => {
    for (;;) {
      const end = held.indexOf("\n");
      if (end !== -1) {
        const line = held.slice(0, end);
        held = held.slice(end + 1);
        return line;
      }
      const { value, done } = await reader.read();
      if (done) return undefined;
      held += value;
    }
  };
  const ready = await within(next());
  if (ready === undefined || !ready.startsWith("ready ")) throw new Error(`The engine announced ${ready}.`);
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
      if (request.method === "autostart.show") await reply({ jsonrpc: "2.0", id: request.id, result: { enabled: false } });
      if (request.method === "autostart.set") {
        writes.push(request.params);
        await reply({ jsonrpc: "2.0", id: request.id, result: request.params });
      }
    }
  })();
  const where = ready.slice("ready ".length);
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

const answerTo = async (target: Endpoint, profile: string, request: object) => {
  const duplex = await within(Effect.runPromise(dial(target).pipe(Effect.provide(Transport.layer))));
  closers.push(async () => duplex.destroy());
  await duplex.write(preface("mcp", profile));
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
  const child = Bun.spawn([process.execPath, entry, "cli", ...args, "--json"], { env, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const [stdout, exitCode] = await within(Promise.all([new Response(child.stdout).text(), child.exited]));
  return { exitCode, output: stdout.trim() === "" ? undefined : JSON.parse(stdout) };
};

const tapped = async (env: Environment, name: string, profile: readonly string[] = []) => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry, "stdio", ...profile], env, stderr: "pipe" });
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

const everyProfile = ["ownmcp_attempt_list", "ownmcp_attempt_show"];

const listedWithDesktopControl = [...everyProfile, "ownmcp_client_list", "ownmcp_limit_set", "ownmcp_limit_show", "ownmcp_schedule_off", "ownmcp_schedule_set", "ownmcp_schedule_show", "ownmcp_schema", "ownmcp_settings_set", "ownmcp_settings_show", "ownmcp_status_show", "ownmcp_storage_reclaim", "ownmcp_storage_show"];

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
    expect({ off: off.exitCode, call: call.includes("ownmcp_settings_set"), writes: engine.writes, changed: idle.arrived.includes("notifications/tools/list_changed"), sentWhileIdle: idle.sent() - sentBefore }).toEqual({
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
      viaMcp: { autostart: false, effective: { state: "available" } },
      other: true,
      before: { autostart: false, effective: { state: "available" } },
      after: { autostart: false, effective: { state: "blocked", source: "group_off" } },
    });
  });

  test("a command-line call acts as the owner and reads any profile, and an MCP call acts as its own profile", async () => {
    const env = environment();
    const first = await daemon(env);
    await cli(env, ["client", "list"]);
    await first.stop();
    fs.mkdirSync(path.dirname(first.store), { recursive: true });
    fs.writeFileSync(first.store, JSON.stringify({ profiles: [{ id: "default", desktopControl: true }, { id: "work", desktopControl: false }] }));
    await daemon(env);
    const client = await mcp(env, "acting-assistant");
    const work = { effectiveFor: { _tag: "group", profile: "work" } };
    const viaCli = (await cli(env, ["settings", "show", "--input", "-"], JSON.stringify(work))).output;
    const viaMcp = await within(client.callTool({ name: "ownmcp_settings_show", arguments: work }));
    expect({ viaCli, viaMcp: { isError: viaMcp.isError, ownProfileOnly: JSON.stringify(viaMcp.content).includes("An MCP client reads the group of its own profile only.") } }).toEqual({
      viaCli: { autostart: false, effective: { state: "blocked", source: "group_off" } },
      viaMcp: { isError: true, ownProfileOnly: true },
    });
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
    expect((await cli(env, ["client", "list"])).output).toEqual({ profiles: [{ id: "default", desktopControl: false }] });
  });

  test("no MCP client can change the switch of a profile", async () => {
    const env = environment();
    await daemon(env);
    const client = await mcp(env, "switching-assistant");
    const call = await within(client.callTool({ name: "ownmcp_client_group", arguments: { id: "default", desktopControl: false } }).then((result) => JSON.stringify(result), (error: unknown) => String(error)));
    expect({ listed: (await listed(client)).includes("ownmcp_client_group"), call: call.includes("ownmcp_client_group"), profiles: (await cli(env, ["client", "list"])).output.profiles.map(({ desktopControl }: { readonly desktopControl: boolean }) => desktopControl) }).toEqual({ listed: false, call: true, profiles: [true] });
  });

  test("an unknown profile ends the shim before the session and gets no tool on a raw connection, and a profile outside the grammar fails before the connection", async () => {
    const env = environment();
    const { target } = await daemon(env);
    const run = async (profile: string) => {
      const shim = Bun.spawn([process.execPath, entry, "stdio", "--client-profile", profile], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      children.push(shim);
      const [written, stderr, exitCode] = await within(Promise.all([new Response(shim.stdout).text(), new Response(shim.stderr).text(), shim.exited]));
      return { written, refusal: stderr.includes("No client profile is named nobody on this device."), exitCode };
    };
    const raw = await answerTo(target, "nobody", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect({ unknown: await run("nobody"), grammar: await run("Claude"), raw, profiles: (await cli(env, ["client", "list"])).output }).toEqual({
      unknown: { written: "", refusal: true, exitCode: 8 },
      grammar: { written: "", refusal: false, exitCode: 2 },
      raw: { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "No client profile is named nobody on this device." } },
      profiles: { profiles: [{ id: "default", desktopControl: true }] },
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
    const { target } = await daemon(env);
    const profileNow = async () => (await cli(env, ["client", "list"])).output.profiles[0];
    await answerTo(target, "default", { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const unnamed = await profileNow();
    const client = await mcp(env, "labelled-assistant");
    await listed(client);
    const named = await profileNow();
    await answerTo(target, "default", { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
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
      callAction(target, "client grant", { principal: { entry: "stdio", profile: "default" }, selection, ...rules, entries: [] });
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
  const servedWith = async (label: string, accounts: ReadonlyArray<Enrolled>) => {
    const root = scratch(label);
    await seedAccounts(root);
    const site = fixtureSite();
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
    const grant = (selection: Grant["selection"], entries: Grant["entries"]) => callAction(target, "client grant", { principal: { entry: "stdio", profile: "default" }, selection, newTools: "level", known: [], entries });
    const outcome = (reply: Awaited<ReturnType<typeof client.called>>) => reply.error?.code ?? errorClassOf(reply) ?? "success";
    const send = async (account?: string) => outcome(await client.called("send_message", { ...(account === undefined ? {} : { account }), conversation: "c-1", text: "hi", intentId: `i-${account ?? "none"}` }));
    const sees = async () => (await client.listed()).includes("send_message");
    return { site, source, target, client, grant, send, sees, outcome };
  };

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

  test("a grant for an account that joins later reaches the running session with a notice, and the call through it succeeds", async () => {
    const { site, source, client, grant, send, sees } = await servedWith("joining-account", [enrolled("a")]);
    client.listen();
    await grant({ kind: "namedAccounts" }, [{ kind: "account", account: "b", integration: "site", level: "readWrite", exceptions: [] }]);
    const hidden = await eventually(sees, false);
    const quiet = client.changes();
    await Effect.runPromise(SubscriptionRef.set(source, [enrolled("a"), enrolled("b")]));
    const visible = await eventually(sees, true);
    const noticed = await eventually(async () => client.changes() > quiet, true);
    expect({ hidden, visible, noticed, call: await send("b"), mutations: site.mutations() }).toEqual({ hidden: false, visible: true, noticed: true, call: "success", mutations: 1 });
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
    const granted = (defaultLevel: "read" | "readWrite") => callAction(target, "client grant", { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel }, newTools: "level", known: [], entries: [] });
    await granted("readWrite");
    const sent = client.called("send_message", { account: "a", conversation: "c-1", text: "hi", intentId: "i-1" });
    await entered.promise;
    let returned = false;
    const reduced = granted("read").then(() => {
      returned = true;
    });
    await Bun.sleep(500);
    const whileHeld = returned;
    release.resolve();
    const reply = await sent;
    await reduced;
    expect({ whileHeld, afterRelease: returned, reply: errorClassOf(reply), mutations: site.mutations() }).toEqual({ whileHeld: false, afterRelease: true, reply: "GrantDenied", mutations: 1 });
  });
});
