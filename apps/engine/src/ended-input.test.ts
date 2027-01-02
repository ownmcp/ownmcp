import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Executor } from "@ownmcp.dev/core/executor";
import { Effect, Schema } from "effect";
import { fixedPorts } from "../../../fixtures/site/site.ts";
import { standingClock } from "../test/connect-engine.ts";
import { siteRecipeWith } from "../test/edited-recipe.ts";
import { scratch } from "../test/harness.ts";
import { childEnvironment, childTarget, fixtureSite, integration, json, platformAt, runDaemon, scriptedLease, testEngine } from "../test/platform-engine.ts";
import { assistantAt, closeAll, enrolmentWith, gate, grantedIn, joinedIn, until } from "../test/registered-accounts.ts";
import { stdioAt } from "../test/stdio-arguments.ts";

const origin = `http://127.0.0.1:${fixedPorts.transport}`;
const stopping: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  await closeAll();
  for (const stop of stopping.splice(0).reverse()) await stop();
});

const apart = 20;
const text = { type: "string" };
const fields = (...names: ReadonlyArray<string>) => ({ type: "object", properties: Object.fromEntries(names.map((name) => [name, text])), required: names });

const recipe = siteRecipeWith({
  "operations.personNow": {
    origin, method: "GET", path: "/changing/people/{person}", input: fields("person"), request: { slots: { person: { from: "input", field: "person" } } },
    projection: { id: "#/id", name: "#/name" }, output: { schema: fields("id", "name") }, effect: "read", class: "read", weight: 1, route: "api",
  },
  "operations.sendNow": {
    origin, method: "POST", path: "/changing/messages", input: fields("person", "name", "text"),
    request: { body: { kind: "json", value: { to: "{to}", text: "{text}", token: "{token}" } }, slots: { to: { from: "role", role: "live", field: "id" }, text: { from: "input", field: "text" }, token: { from: "unique", as: "uuid" } } },
    projection: { id: "#/id" }, output: { schema: fields("id") }, effect: "write", class: "changes", weight: 1, route: "send", condition: "exclusive_session",
    outcomes: [{ status: 201, equal: { "#/to": { from: "role", role: "live", field: "id" } }, outcome: "committed" }],
  },
  "tools.send_now": { description: "Sends a message to a person.", task: { kind: "write", live: { operation: "personNow", targets: [{ compare: [{ field: "id", input: "person" }, { field: "name", input: "name" }], to: "id" }] }, write: "sendNow", message: { text: "text", read: "list_messages" } } },
  "limits.classes.changes": { window: "utcDay", recommended: 400, maximum: 500, apartSeconds: apart },
  "limits.classes.read": { window: "utcDay", recommended: 4_000, maximum: 5_000 },
  "limits.routes.send": { perMinute: 4_000 },
  "limits.routes.api": { perMinute: 4_000 },
  "limits.accountPerDay": 9_000,
});

const decodeWrites = Schema.decodeUnknownSync(Schema.Struct({ attempts: Schema.Array(Schema.Struct({ state: Schema.String })) }));

const engine = async (around: (site: Executor) => Executor = (site) => site) => {
  const home = scratch("ended-input");
  const root = path.join(home, "data");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const [account = ""] = await joinedIn(root, 1);
  grantedIn(root, { [account]: "readWrite" });
  let sent = 0;
  const site = fixtureSite(({ operation, account }) => {
    if (operation === "transportSession") return json(200, { account: { id: account, name: account } });
    if (operation === "personNow") return json(200, { account, id: "pat", name: "Pat Ray" });
    return operation === "sendNow" ? json(201, { account, id: `x-${(sent += 1)}`, to: "pat" }) : undefined;
  });
  const { lease } = scriptedLease(() => Effect.succeed(around(site.executor)));
  const target = childTarget(home);
  const { clock, due, pass } = standingClock();
  const running = runDaemon(platformAt(root).place, target, undefined, enrolmentWith({ ...lease, retire: () => Effect.void }, new Map([[integration, recipe]])), clock);
  await running.announced;
  stopping.push(running.stop);
  const { outcome } = await assistantAt(target);
  const write = (text: string) => ({ name: "send_now", arguments: { account, person: "pat", name: "Pat Ray", text } });
  const stateOf = async () => decodeWrites(await outcome("ownmcp_attempt_list", { tool: "send_now", account, limit: 1 })).attempts[0]?.state;
  const first = async () => {
    await outcome("send_now", write("First").arguments);
  };
  const standsInLine = () => until(async () => due(apart) === 1);
  const settled = () => until(async () => !["in_progress", "pending", undefined].includes(await stateOf()));
  return { env: childEnvironment(home), command: [process.execPath, ...testEngine, ...stdioAt(root, "default")], account, sent: () => sent, pass, write, first, standsInLine, settled, stateOf };
};

type Started = Awaited<ReturnType<typeof engine>>;

type Call = { readonly name: string; readonly arguments: Schema.JsonObject };

const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "ended-input", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} };

const lineOf = ({ name, arguments: input }: Call, id = 1) => `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: input, _meta: meta } })}\n`;

const shimOf = ({ command, env }: Started) => {
  const shim = Bun.spawn(command, { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  stopping.push(async () => {
    shim.kill("SIGKILL");
    await shim.exited;
  });
  const answer = new Response(shim.stdout).text();
  const ask = async (call: Call, id?: number) => {
    shim.stdin.write(lineOf(call, id));
    await shim.stdin.flush();
  };
  return { ask, endInput: async () => void (await shim.stdin.end()), answer };
};

const program = `
const child = Bun.spawn(JSON.parse(process.env.COMMAND), { env: process.env, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
child.stdin.write(process.env.LINE);
await child.stdin.flush();
console.log(child.pid);
await child.exited;
`;

const gone = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    return;
  }
};

type Leaves = (started: Started, call: Call) => Promise<() => Promise<unknown>>;

const leaving: ReadonlyArray<readonly [string, Leaves]> = [
  [
    "its program is killed",
    async ({ command, env }, call) => {
      const assistant = Bun.spawn([process.execPath, "-e", program], { env: { ...env, COMMAND: JSON.stringify(command), LINE: lineOf(call) }, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
      const { value } = await assistant.stdout.getReader().read();
      const shim = Number(new TextDecoder().decode(value));
      stopping.push(async () => gone(shim));
      return async () => {
        assistant.kill("SIGKILL");
        await assistant.exited;
      };
    },
  ],
  [
    "it closes the input alone",
    async (started, call) => {
      const shim = shimOf(started);
      await shim.ask(call);
      return shim.endInput;
    },
  ],
  [
    "the official client closes",
    async ({ command: [command = "", ...args], env }, call) => {
      const client = new Client({ name: "ended-input", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
      await client.connect(new StdioClientTransport({ command, args, env: { ...env }, stderr: "ignore" }));
      void client.callTool(call).catch(() => undefined);
      return async () => {
        const closing = client.close();
        stopping.push(() => closing);
      };
    },
  ],
];

describe("the end of the input of ownmcp stdio", () => {
  test.each(leaving)("keeps a message that still stands in line from its site if %s 0.3 s before its turn", async (_, leaves) => {
    const started = await engine();
    await started.first();
    const end = await leaves(started, started.write("Second"));
    const waited = await started.standsInLine();
    await started.pass(apart - 1);
    const before = started.sent();
    await end();
    await Bun.sleep(700);
    await started.pass(2);
    await started.settled();
    expect({ waited, before, state: await started.stateOf(), sent: started.sent() }).toEqual({ waited: true, before: 1, state: "not_sent", sent: 1 });
  }, 60_000);

  test("keeps every waiting message from its site if the input ends behind more open calls than one connection takes", async () => {
    const reads = gate();
    const started = await engine((site) => ({ ...site, read: (request) => Effect.andThen(reads.wait, site.read(request)) }));
    const shim = shimOf(started);
    for (let id = 1; id <= 160; id += 1) {
      await shim.ask(started.write(`Message ${id}`), id);
      await Bun.sleep(5);
    }
    await reads.reached;
    await shim.endInput();
    await Bun.sleep(700);
    reads.open();
    for (let turn = 0; turn < 4; turn += 1) {
      await Bun.sleep(200);
      await started.pass(apart + 1);
    }
    expect(started.sent()).toBe(0);
  }, 60_000);

  test("tells a caller that still listens why its message was not sent", async () => {
    const started = await engine();
    await started.first();
    const shim = shimOf(started);
    await shim.ask(started.write("Second"));
    await started.standsInLine();
    await shim.endInput();
    await Bun.sleep(700);
    await started.pass(apart + 1);
    expect(await shim.answer).toContain("CallerLeft (caller_left): The caller cancelled this call or closed its input before OwnMCP sent this change. Keep the input open until the answer.");
  }, 60_000);

  test.each([
    ["a read", "read", { name: "get_conversation", arguments: { id: "c-1" } }, 0],
    ["a message that is at its site", "write", undefined, 1],
  ] as const)("lets %s run on and delivers its answer", async (_, held, call, sent) => {
    const atSite = gate();
    const started = await engine((site) => ({
      ...site,
      read: (request) => Effect.andThen(held === "read" ? atSite.wait : Effect.void, site.read(request)),
      write: (request) => Effect.tap(site.write(request), () => (held === "write" ? atSite.wait : Effect.void)),
    }));
    const shim = shimOf(started);
    await shim.ask(call === undefined ? started.write("First") : { name: call.name, arguments: { ...call.arguments, account: started.account } });
    await atSite.reached;
    await shim.endInput();
    await Bun.sleep(700);
    atSite.open();
    const { result } = JSON.parse(await shim.answer);
    expect({ isError: result.isError ?? false, hasValue: typeof result.structuredContent, sent: started.sent() }).toEqual({ isError: false, hasValue: "object", sent });
  }, 60_000);
});
