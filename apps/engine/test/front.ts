import { spawn } from "node:child_process";
import path from "node:path";
import { Option, Schema } from "effect";
import { version } from "../src/version.ts";
import {
  buildEngine,
  type Era,
  isMessage,
  isolatedEnvironment,
  july,
  names,
  onFinish,
  open,
  requestLines,
  row,
  run,
  scratch,
  script,
  startDaemon,
  tracked,
  verdict,
  within,
} from "./harness.ts";
import { fixtureGrace } from "./grace.ts";
import { stdioIn } from "./stdio-arguments.ts";
import { stagedEngine } from "./tailscale-route/compiled-engine.ts";
import { httpCells } from "./tailscale-route/http-cells.ts";

await script(async () => {
  const viewUri = "ui://fixture/view";
  const viewMime = "text/html;profile=mcp-app";
  const viewHtml = "<p>Fixture</p>";

  const work = scratch("front");
  const engine = await buildEngine(work, path.join(import.meta.dir, "fixture-engine.ts"));
  const env = isolatedEnvironment();
  const daemon = await startDaemon(engine, env);

  const connect = async (era: Era) => {
    const client = await within(era.connect({ command: engine, env }), 10_000, `The connection of ${era.name}`);
    onFinish(() => client.close().catch(() => undefined));
    return client;
  };

  const same = (seen: unknown, expected: unknown) => Bun.deepEquals(seen, expected);

  const era = july;
  const client = await connect(era);

  await row(`${era.name}: the catalog lists the fixture tools and ownmcp_status_show`, async () => {
    const listed = names(await client.listTools());
    return verdict(["ownmcp_status_show", "read", "view", "write"].every((name) => listed.includes(name)), JSON.stringify(listed));
  });

  await row(`${era.name}: the write tool carries the four annotations`, async () => {
    const annotations = (await client.listTools()).tools.find((tool) => tool.name === "write")?.annotations;
    return verdict(same(annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: true }), JSON.stringify(annotations));
  });

  await row(`${era.name}: the view tool carries the _meta that points to its ui:// resource`, async () => {
    const meta = (await client.listTools()).tools.find((tool) => tool.name === "view")?._meta;
    return verdict(same(meta, { ui: { resourceUri: viewUri } }), JSON.stringify(meta));
  });

  await row(`${era.name}: the ui:// resource reads back`, async () => {
    const contents = (await client.readResource(viewUri)).contents;
    return verdict(same(contents, [{ uri: viewUri, mimeType: viewMime, text: viewHtml, _meta: { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } } } }]), JSON.stringify(contents));
  });

  await row(`${era.name}: a server/discover with no initialize before it negotiates 2026-07-28 and advertises the tool list change`, async () => {
    const shim = await run([engine, ...stdioIn(env)], { env, stdin: requestLines(["server/discover"]), timeoutMs: 10_000 });
    const answer = shim.stdout
      .split("\n")
      .filter((line) => line !== "")
      .map((line): unknown => JSON.parse(line))
      .find((message) => isMessage(message) && message.id === 1);
    const result = isMessage(answer) && isMessage(answer.result) ? answer.result : undefined;
    const seen = { versions: result?.supportedVersions, tools: isMessage(result?.capabilities) ? result.capabilities.tools : undefined, exit: shim.exitCode };
    return verdict(same(seen, { versions: ["2026-07-28"], tools: { listChanged: true }, exit: 0 }), JSON.stringify(seen));
  });

  await row(`${era.name}: a call returns its output as structured content and as text, with the server's identity in its _meta`, async () => {
    const result = await client.callTool("read", {});
    const seen = { structured: result.structuredContent, content: result.content, server: isMessage(result._meta) ? result._meta["io.modelcontextprotocol/serverInfo"] : undefined };
    return verdict(same(seen, { structured: { tool: "read" }, content: [{ type: "text", text: '{"tool":"read"}' }], server: { name: "ownmcp", version } }), JSON.stringify(seen));
  });

  await row(`${era.name}: a listen for the tool list change is acknowledged with its filter`, async () => {
    const listener = await connect(era);
    const acknowledged = listener.arrival("notifications/subscriptions/acknowledged");
    await listener.watchTools();
    const notification = await within(acknowledged, 5_000, "The acknowledgment");
    const filter = isMessage(notification.params) ? notification.params.notifications : undefined;
    return verdict(same(filter, { toolsListChanged: true }), JSON.stringify(notification));
  });

  await row(`${era.name}: the write tool's input schema requires its value, and the engine refuses a value outside it with zero writes`, async () => {
    const write = (await client.listTools()).tools.find((tool) => tool.name === "write");
    const refused = await client.callTool("write", { value: "x" });
    const before = names(await client.listTools());
    const error = isMessage(refused._meta) && isMessage(refused._meta["ownmcp/error"]) ? refused._meta["ownmcp/error"].class : undefined;
    const seen = { required: write?.inputSchema?.required, error, listed: before.includes("x") };
    return verdict(same(seen, { required: ["value"], error: "InputInvalid", listed: false }), JSON.stringify(seen));
  });

  await row(`${era.name}: a tool added at run time is listed and called after the list change`, async () => {
    const added = "added-july";
    await client.watchTools();
    const change = client.arrival("notifications/tools/list_changed");
    const written = await client.callTool("write", { value: added });
    await within(change, 5_000, "The list change");
    const listed = names(await client.listTools());
    const called = await client.callTool(added, {});
    return verdict(
      same(written.structuredContent, { tool: "write" }) && listed.includes(added) && same(called.structuredContent, { tool: added }),
      `write ${JSON.stringify(written.structuredContent)}, listed ${JSON.stringify(listed)}, ${added} ${JSON.stringify(called.structuredContent)}`,
    );
  });

  await row(`${era.name}: a second client that sends no request receives the list change`, async () => {
    const idle = await connect(era);
    await idle.watchTools();
    const change = idle.arrival("notifications/tools/list_changed");
    const requestsBefore = idle.sent();
    const added = "idle-july";
    await client.callTool("write", { value: added });
    const notification = await within(change, 5_000, "The idle client's list change");
    const requestsDuring = idle.sent() - requestsBefore;
    const listed = names(await idle.listTools());
    return verdict(
      !("id" in notification) && requestsDuring === 0 && listed.includes(added),
      `notification ${JSON.stringify(notification)}, requests while idle ${requestsDuring}, listed ${JSON.stringify(listed)}`,
    );
  });

  await row(`${era.name}: a call that runs while a request with its id arrives resolves with its own result`, async () => {
    const departed = client.departure("tools/call");
    const answer = client.callTool("slow", { ms: 1_500 });
    const { id, params } = await within(departed, 5_000, "The call's request");
    await client.inject({ jsonrpc: "2.0", id, method: "tools/list", ...(isMessage(params) && "_meta" in params ? { params: { _meta: params._meta } } : {}) });
    const outcome = await within(
      answer.then(
        (result) => ({ result: result.structuredContent }),
        (error: unknown) => ({ error: String(error) }),
      ),
      10_000,
      "The call's result",
    );
    return verdict(same(outcome, { result: { tool: "slow" } }), `id ${JSON.stringify(id)}, outcome ${JSON.stringify(outcome)}`);
  });

  const largeText = 4 * 1024 * 1024;
  const largeCall = requestLines(["server/discover"], ["tools/call", { name: "large", arguments: { bytes: largeText } }]);

  const LargeAnswer = Schema.Struct({ id: Schema.Literal(2), result: Schema.Struct({ structuredContent: Schema.Struct({ text: Schema.String }) }) });

  const largeAnswerLength = (stdout: string) =>
    stdout
      .split("\n")
      .filter((line) => line !== "")
      .flatMap((line) => Option.toArray(Schema.decodeUnknownOption(Schema.fromJsonString(LargeAnswer))(line)))[0]?.result.structuredContent.text.length;

  const unreadShim = () => {
    const shim = spawn(engine, stdioIn(env), { env, stdio: ["pipe", "pipe", "ignore"] });
    const closed = new Promise<void>((resolve) => shim.once("close", () => resolve()));
    onFinish(() => within(closed, 5_000, `The close of the shim ${shim.pid}`));
    if (shim.pid !== undefined) tracked(shim.pid);
    shim.stdout.pause();
    shim.stdin.end(largeCall);
    const exited = new Promise<number | null>((resolve) => shim.once("exit", resolve));
    const output = async () => {
      let text = "";
      shim.stdout.setEncoding("utf8");
      for await (const chunk of shim.stdout) text += String(chunk);
      return text;
    };
    return { exited, output };
  };

  await row("a client that waits 1 s before it reads a 4 MiB last response through the stdio shim gets every byte", async () => {
    const shim = unreadShim();
    await Bun.sleep(1_000);
    const [text, exitCode] = await within(Promise.all([shim.output(), shim.exited]), 10_000, "The late reader's output");
    const length = largeAnswerLength(text);
    return verdict(length === largeText && exitCode === 0, `answer text of ${length} characters, shim exit ${exitCode}`);
  });

  await row(`the stdio shim of a client that never reads its output exits within ${fixtureGrace + 3_000} ms, and the daemon serves the next client`, async () => {
    const started = performance.now();
    const shim = unreadShim();
    const exitCode = await within(shim.exited, fixtureGrace + 3_000, "The exit of the unread shim").catch(() => "none");
    const ms = Math.round(performance.now() - started);
    const next = names(await (await connect(july)).listTools());
    return verdict(exitCode !== "none" && ms >= fixtureGrace && next.includes("ownmcp_status_show"), `shim exit ${exitCode} after ${ms} ms, next client lists ${JSON.stringify(next)}`);
  });

  await row("the stdio shim of a call whose daemon gets killed exits non-zero and names the lost engine on stderr", async () => {
    const shim = Bun.spawn([engine, ...stdioIn(env)], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    tracked(shim.pid);
    void shim.stdin.write(requestLines(["server/discover"], ["tools/call", { name: "slow", arguments: { ms: 30_000 } }]));
    void shim.stdin.flush();
    const output = shim.stdout.getReader();
    const first = await within(output.read(), 10_000, "The discovery response");
    process.kill(daemon.pid, "SIGKILL");
    const exitCode = await within(shim.exited, 5_000, "The exit of the shim after the daemon's kill");
    const stderr = await shim.stderr.text();
    const lost = "the engine closed the connection before the session ended";
    const answered = new TextDecoder().decode(first.value).includes('"id":2');
    return verdict(exitCode === 7 && stderr.includes(lost) && !answered, `shim exit ${exitCode}, stderr ${JSON.stringify(stderr.trim())}, response to the call ${answered}`);
  });

  await row("the same rows through an installed package", async () => open("no installed package exists yet"));
  await httpCells("compiled", () => stagedEngine(scratch("staged")), process.platform === "linux" ? open : undefined);
});
