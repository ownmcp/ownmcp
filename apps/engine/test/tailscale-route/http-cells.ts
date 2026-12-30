import path from "node:path";
import { errorMeta } from "@ownmcp.dev/contracts/errors";
import { Effect, Schema } from "effect";
import { freshSelector, layerAccountRegistry } from "../../src/account-registry.ts";
import { removeOnceReleased } from "../../../../packages/browser/test/removal.ts";
import { AccountRegistry } from "../../src/accounts.ts";
import { type Endpoint, socketIn } from "../../src/endpoint.ts";
import { projected } from "../../src/probe-projection.ts";
import { closedGrant, tailscale } from "../../src/profiles.ts";
import { writeCopy } from "../../src/recipe-file.ts";
import { version } from "../../src/version.ts";
import { currentUserSid } from "../../src/windows/pipe.ts";
import { type Environment, onFinish, open, pass, row, run, scratch, tracked, verdict, within } from "../harness.ts";
import { callAction, grantOver } from "../platform-engine.ts";
import { copyNamed } from "../recipe-copies.ts";
import { loadedAddon, ownCredentials } from "./compiled-engine.ts";
import { closeRoutes, host, issuer, listen, message, post, rpc } from "./harness.ts";
import { assistantOf } from "./sdk-client.ts";
import { signInOver } from "./sign-in.ts";

const Line = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ name: Schema.Literal("issuer"), store: Schema.Literal("opened") }),
    Schema.Struct({ name: Schema.Literal("issuer"), store: Schema.Literal("closed"), cause: Schema.String }),
    Schema.Struct({ name: Schema.Literal("route"), address: Schema.String, port: Schema.Number, endpoint: Schema.String }),
  ]),
);

const targetAt = (endpoint: string): Endpoint => (process.platform === "win32" ? { kind: "pipe", path: endpoint, owner: currentUserSid() } : socketIn(path.dirname(endpoint)));

const startAt = (engine: string, folder: string, env: Environment, flags: ReadonlyArray<string>) => {
  const child = Bun.spawn([engine, "probe", "issuer", folder, ...flags], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  tracked(child.pid);
  const errors = new Response(child.stderr).text();
  const output = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  const next = async () => {
    while (!text.includes("\n")) {
      const read = await output.read();
      if (read.done) throw new Error(`The probe ended early: ${text}${await errors}`);
      text += read.value;
    }
    const end = text.indexOf("\n");
    const line = Schema.decodeUnknownSync(Line)(text.slice(0, end));
    text = text.slice(end + 1);
    return line;
  };
  const line = () => within(next(), 60_000, "The next line of the probe");
  const stop = async () => {
    void child.stdin.end();
    return { exit: await within(child.exited, 40_000, "The end of the probe"), errors: await errors };
  };
  return { line, stop };
};

const openedAt = async (engine: string, folder: string, env: Environment, flags: ReadonlyArray<string> = ["--host", host]) => {
  const probe = startAt(engine, folder, env, flags);
  const first = await probe.line();
  if (first.name === "issuer" && first.store === "closed") return { closed: first.cause } as const;
  const route = await probe.line();
  if (route.name !== "route") throw new Error("The probe names no route.");
  return { ...probe, closed: undefined, first, port: route.port, target: targetAt(route.endpoint), address: route.address };
};

const seeded = async (folder: string) => {
  const copy = copyNamed("Fixture");
  const [site] = copy.sites;
  if (site === undefined) throw new Error("The copy holds no integration.");
  await Effect.runPromise(writeCopy(folder, copy));
  const published = await Effect.runPromise(Effect.flatMap(AccountRegistry, ({ enrol }) => enrol(freshSelector(), site.id, "several")).pipe(Effect.provide(layerAccountRegistry(folder)), Effect.scoped));
  if (published._tag !== "Done") throw new Error(`The account is not enrolled: ${JSON.stringify(published)}`);
  return published.account;
};

const metaKey = (name: string) => `io.modelcontextprotocol/${name}`;

const same = (seen: unknown, expected: unknown) => Bun.deepEquals(seen, expected, true);

const judged = (seen: unknown, expected: unknown) => verdict(same(seen, expected), same(seen, expected) ? JSON.stringify(seen) : `${JSON.stringify(seen)}, expected ${JSON.stringify(expected)}`);

const fixtures = ["ownmcp_probe_boom", "ownmcp_probe_card", "ownmcp_probe_projection", "ownmcp_probe_write"];

export const httpCells = async (form: "compiled" | "installed", staged: () => Promise<string>, locked: typeof open = (observed) => verdict(false, observed)) => {
  const cell = (name: string, check: Parameters<typeof row>[1]) => row(`the HTTP cells of the ${form} engine: ${name}`, check);
  onFinish(closeRoutes);
  const folder = path.join(scratch("issuer"), "data");
  const start = async () => {
    const engine = await staged();
    const addon = await loadedAddon(engine);
    const env = await ownCredentials();
    const forgetIn = (own: string) => run([engine, "probe", "issuer", own, "--forget"], { env });
    const forget = () => forgetIn(folder);
    onFinish(async () => void (await forget()));
    return { engine, addon, env, forgetIn, forget, started: await openedAt(engine, folder, env) };
  };
  const held = await start().catch((error: unknown) => String(error));
  const opening = "the store of the registrations opens on the addon beside the engine before the first sign-in";
  if (typeof held === "string") return cell(opening, async () => verdict(false, held));
  const { engine, addon, env, forgetIn, forget, started } = held;
  if (started.closed !== undefined) {
    const seen = `${addon}, ${started.closed}`;
    return cell(opening, async () => (started.closed.startsWith("StoreLocked") ? locked(seen) : verdict(false, seen)));
  }
  await cell(opening, async () => pass(`${addon}, ${JSON.stringify(started.first)}`));

  let current: { readonly port: number } = started;
  const wire = signInOver(() => current.port);
  const sent = (token: string, headers: Readonly<Record<string, string>> = {}) => ({ path: "/mcp", token, headers });
  const calling = (token: string, id: number | string, name: string, input: unknown, headers: Readonly<Record<string, string>> = {}) =>
    rpc(post(current, "tools/call", { name, arguments: input }, sent(token, headers), JSON.stringify(message(id, "tools/call", { name, arguments: input }))));
  const toolsOf = async (token: string): Promise<ReadonlyArray<{ readonly name: string; readonly inputSchema: unknown; readonly outputSchema?: unknown; readonly _meta?: unknown }>> => (await rpc(post(current, "tools/list", {}, sent(token)))).body.result.tools;
  const namesOf = async (token: string) => (await toolsOf(token)).map(({ name }) => name);

  await cell("the MCP client signs in by the address alone, lists the four tools beside the product's and calls one", async () => {
    const assistant = assistantOf(() => current.port, { name: "ownmcp_probe_card", arguments: {} });
    const signedIn = await assistant.signIn();
    const { peer } = await assistant.connecting();
    const { tools } = await peer.listTools();
    const names = tools.map(({ name }) => name);
    const listedCard = tools.find(({ name }) => name === "ownmcp_probe_card");
    const answers = [];
    for (const [name, input] of [["ownmcp_probe_card", {}], ["ownmcp_probe_write", { value: "peer" }], ["ownmcp_probe_projection", {}]] as const) answers.push((await peer.callTool({ name, arguments: input })).structuredContent);
    const boom = await peer.callTool({ name: "ownmcp_probe_boom", arguments: {} }).then(() => "answered", (error: { readonly code?: number }) => error.code);
    const seen = { address: started.address, signedIn, listed: [...fixtures, "ownmcp_attempt_list"].filter((name) => names.includes(name)).length, card: [listedCard?.outputSchema, listedCard?._meta], answers, boom };
    return judged(seen, { address: `${issuer}/mcp`, signedIn: true, listed: 5, card: [{ type: "object", properties: { tool: { type: "string" } }, required: ["tool"], additionalProperties: false }, { ui: { resourceUri: "ui://ownmcp-probe/card" } }], answers: [{ tool: "card" }, { tool: "write" }, projected], boom: -32603 });
  });

  await cell("a sign-in gives a token, a refresh the next one, a revocation ends it, and a wrong code gets none", async () => {
    const { id, access, refresh } = await wire.signedIn();
    const next = await wire.refresh(id, refresh);
    const statusOf = async (token: string) => (await calling(token, 1, "ownmcp_attempt_list", {})).status;
    const before = await statusOf(access);
    const renewed = await statusOf(next.body.access_token);
    const revoked = (await wire.revoke(id, next.body.access_token)).status;
    const wrong = await wire.exchange(id, "no-code");
    return judged({ before, renewed, revoked, after: await statusOf(next.body.access_token), wrong: [wrong.status, wrong.body.error] }, { before: 200, renewed: 200, revoked: 200, after: 401, wrong: [400, "invalid_grant"] });
  });

  const { id: client, access, refresh } = await wire.signedIn();

  for (const id of ["007", 7])
    await cell(`a card, a refusal, a defect, a wrong input, an input that is no object and mixed items keep the ${typeof id} id`, async () => {
      const card = await calling(access, id, "ownmcp_probe_card", {});
      const denied = await calling(access, id, "ownmcp_probe_write", { value: "denied" }, { "mcp-param-value": "denied" });
      const invalid = await calling(access, id, "ownmcp_probe_write", { value: 7 }, { "mcp-param-value": "7" });
      const malformed = await calling(access, id, "ownmcp_probe_write", 7);
      const boom = await calling(access, id, "ownmcp_probe_boom", {});
      const mixed = await calling(access, id, "ownmcp_probe_projection", {});
      const textOf = ({ body }: typeof card) => JSON.parse(body.result.content[0].text);
      const refusalOf = ({ body }: typeof card) => [body.result.isError, body.result._meta[errorMeta].class, body.result._meta[errorMeta].code, body.result._meta[errorMeta].nextAction.kind];
      const seen = {
        ids: [card, denied, invalid, malformed, boom, mixed].map(({ body }) => body.id),
        card: [card.body.result.structuredContent, textOf(card), card.body.result._meta[metaKey("serverInfo")]],
        denied: refusalOf(denied),
        invalid: refusalOf(invalid),
        malformed: malformed.body.error.code,
        boom: [boom.body.error.code, JSON.stringify(boom.body).includes("secret")],
        mixed: [mixed.body.result.structuredContent, textOf(mixed)],
      };
      return judged(seen, {
        ids: Array(6).fill(id),
        card: [{ tool: "card" }, { tool: "card" }, { name: "ownmcp", version }],
        denied: [true, "GrantDenied", "grant_denied", "ask_the_user"],
        invalid: [true, "InputInvalid", "input_invalid", "correct_input"],
        malformed: -32602,
        boom: [-32603, false],
        mixed: [projected, projected],
      });
    });

  await cell("the header that mirrors a parameter is listed, a matching value runs the tool and every other one runs nothing", async () => {
    const declared = JSON.stringify((await toolsOf(access)).find(({ name }) => name === "ownmcp_probe_write")?.inputSchema).includes('"x-mcp-header":"Value"');
    const mirrored = async (value: string, header: string) => {
      const { status, body } = await calling(access, 5, "ownmcp_probe_write", { value }, { "mcp-param-value": header });
      return [status, body.error?.code, (await namesOf(access)).includes(`ownmcp_probe_${value}`)];
    };
    const seen = { declared, matching: await mirrored("abc", "=?base64?YWJj?="), sentinel: await mirrored("abd", "=?BASE64?YWJk?="), other: await mirrored("abe", "xyz") };
    return judged(seen, { declared: true, matching: [200, undefined, true], sentinel: [400, -32020, false], other: [400, -32020, false] });
  });

  await cell("a tool added at run time reaches a second listen of the registration, which sends nothing else", async () => {
    const [first, second] = [await listen(current, "A", sent(access)), await listen(current, "A", sent(access))];
    await calling(access, 5, "ownmcp_probe_write", { value: "added" }, { "mcp-param-value": "added" });
    await second.heard(1);
    const seen = { changes: second.changes(), called: (await calling(access, 6, "ownmcp_probe_added", {})).body.result.structuredContent };
    first.socket.destroy();
    second.socket.destroy();
    return judged(seen, { changes: 1, called: { tool: "added" } });
  });

  await cell("a first call without a discovery runs, and a capability of one request confers nothing on the next", async () => {
    const asked = (capabilities: object) => {
      const { params, ...envelope } = message(1, "tools/call", { name: "ownmcp_probe_card", arguments: {} });
      const { "io.modelcontextprotocol/clientCapabilities": _capabilities, ...meta } = params._meta;
      return rpc(post(current, "tools/call", { name: "ownmcp_probe_card" }, sent(access), JSON.stringify({ ...envelope, params: { ...params, _meta: { ...meta, ...capabilities } } })));
    };
    const [declared, without] = [await asked({ [metaKey("clientCapabilities")]: { roots: {} } }), await asked({})];
    return judged({ declared: declared.status, without: [without.status, without.body.error.code] }, { declared: 200, without: [400, -32602] });
  });

  await cell("the tools of the owner alone are missing from the list, and a call of one is unknown", async () => {
    const owners = ["ownmcp_settings_show", "ownmcp_storage_show", "ownmcp_storage_reclaim"];
    const listed = await namesOf(access);
    const codes = [];
    for (const name of owners) codes.push((await calling(access, 1, name, {})).body.error?.code);
    return judged({ listed: owners.filter((name) => listed.includes(name)), codes }, { listed: [], codes: [-32602, -32602, -32602] });
  });

  await cell("a sign-in without --host succeeds, and --forget keeps the keys while the probe runs", async () => {
    const own = path.join(scratch("no-host"), "data");
    const opened = await openedAt(engine, own, env, []);
    onFinish(async () => void (await forgetIn(own)));
    if (opened.closed !== undefined) return verdict(false, opened.closed);
    const { host: name } = new URL(opened.address);
    const over = signInOver(() => opened.port, name);
    const { id, access: token, refresh: spent } = await over.signedIn();
    const called = await rpc(post(opened, "tools/call", { name: "ownmcp_probe_card", arguments: {} }, sent(token, { host: name })));
    const next = await over.refresh(id, spent);
    const during = await forgetIn(own);
    const { exit } = await opened.stop();
    const after = await forgetIn(own);
    const seen = { called: called.body.result?.structuredContent, refreshed: next.status, during: [during.exitCode, during.stdout, during.stderr.includes("A run of this probe uses this folder. Every key stays.")], exit, after: [after.exitCode, after.stdout.includes('"forgotten":0')] };
    return judged(seen, { called: { tool: "card" }, refreshed: 200, during: [1, "", true], exit: 0, after: [0, false] });
  });

  await cell("--forget removes a key that a deleted folder left behind", async () => {
    const own = path.join(scratch("deleted"), "data");
    onFinish(async () => void (await forgetIn(own)));
    const ranOnce = async () => {
      const opened = await openedAt(engine, own, env);
      return opened.closed ?? (await opened.stop()).exit;
    };
    const first = await ranOnce();
    await removeOnceReleased(own);
    const second = await ranOnce();
    const { exitCode, stdout } = await forgetIn(own);
    const seen = { first, second, forgotten: [exitCode, stdout.trim()], keyless: await ranOnce() };
    return judged(seen, { first: 0, second: 0, forgotten: [0, '{"name":"issuer","forgotten":1}'], keyless: "StoreRefused (store_refused): KeyMissing" });
  });

  await cell("the registration survives a new start, hears a changed grant on its second listen, ends with client remove, and its store with the keys", async () => {
    const stopped = await started.stop();
    const account = await seeded(folder);
    const again = await openedAt(engine, folder, env);
    if (again.closed !== undefined) return verdict(false, again.closed);
    current = again;
    const next = await wire.refresh(client, refresh);
    const token: string = next.body.access_token;
    const provided = async () => (await namesOf(token)).filter((name) => name.includes("whoami")).length;
    const before = await provided();
    const [first, second] = [await listen(current, "A", sent(token)), await listen(current, "A", sent(token))];
    await grantOver(again.target, closedGrant(tailscale({ issuer, clientId: client })), [account]);
    await second.heard(1);
    const after = await provided();
    await callAction(again.target, "client remove", { registration: client });
    await Promise.all([first.ended(), second.ended()]);
    const removed = [(await calling(token, 1, "ownmcp_attempt_list", {})).status, (await wire.refresh(client, next.body.refresh_token)).body.error];
    const page = await wire.authorizing(client);
    const ended = await again.stop();
    const forgotten = await forget();
    const keyless = await openedAt(engine, folder, env);
    const leaked = [host, client, token, "secret-", "probe@example.com"].filter((secret) => `${stopped.errors}${ended.errors}`.includes(secret));
    const seen = { exits: [stopped.exit, ended.exit, forgotten.exitCode], keyless: keyless.closed, refreshed: next.status, before, after, removed, page: [page.status, page.location], leaked };
    return judged(seen, { exits: [0, 0, 0], keyless: "StoreRefused (store_refused): KeyMissing", refreshed: 200, before: 1, after: 0, removed: [401, "invalid_grant"], page: [400, null], leaked: [] });
  });
};
