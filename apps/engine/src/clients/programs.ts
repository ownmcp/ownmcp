import fs from "node:fs";
import path from "node:path";
import { type Launch, type LocalClient, protocolRevision } from "@ownmcp.dev/actions/clients";
import { Effect, Option, Schema } from "effect";
import { system } from "../system.ts";
import { version } from "../version.ts";
import { entryIn, fingerprintOf } from "./document.ts";
import type { Reach } from "./reach.ts";

export type Change = { readonly file: string; readonly launch: Launch | undefined; readonly expected: string | undefined; readonly until: number };

export type Write = (client: LocalClient, change: Change) => Effect.Effect<void>;

type Environment = { readonly [name: string]: string | undefined };

type Started = Bun.Subprocess<"pipe", "pipe", "ignore">;

export const ownTest = `ownmcp-own-test-${crypto.randomUUID()}`;

const quiet = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };

const signedOut = ["-c", "features.plugins=false", "-c", "cli_auth_credentials_store=ephemeral"];

const ownTestWait = 15_000;

const endWait = 2000;

const stopped = async (child: Started) => {
  if (system !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  } else if (child.exitCode === null) {
    await Bun.spawn([path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "taskkill.exe"), "/T", "/F", "/PID", String(child.pid)], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true }).exited;
  }
  await Promise.race([child.exited, Bun.sleep(endWait)]);
};

const during = async <A>(program: string, args: ReadonlyArray<string>, env: Environment, wait: number, use: (child: Started) => Promise<A>): Promise<A | undefined> => {
  const child = Bun.spawn([program, ...args], { cwd: path.parse(program).root, env, stdin: "pipe", stdout: "pipe", stderr: "ignore", windowsHide: true, detached: system !== "win32" });
  const late = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => late.resolve(undefined), wait);
  try {
    return await Promise.race([use(child), late.promise]);
  } finally {
    clearTimeout(timer);
    await stopped(child);
  }
};

const Answer = Schema.fromJsonString(Schema.Struct({ id: Schema.optionalKey(Schema.Unknown), result: Schema.optionalKey(Schema.Unknown) }));

const answerOf = Schema.decodeUnknownOption(Answer);

const linesOf = async function* (stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = parts.pop() ?? "";
    yield* parts;
  }
};

const conversation = ({ stdin, stdout }: Started) => {
  const lines = linesOf(stdout);
  let last = 0;
  const tell = async (message: { readonly [name: string]: unknown }) => {
    await stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    await stdin.flush();
  };
  const ask = async (method: string, params: { readonly [name: string]: unknown }): Promise<unknown> => {
    last += 1;
    const id = last;
    await tell({ id, method, params });
    for (;;) {
      const { value, done } = await lines.next();
      if (done === true) return undefined;
      const answer = Option.getOrUndefined(answerOf(value));
      if (answer?.id === id) return answer.result;
    }
  };
  return { tell, ask };
};

const Layers = Schema.Struct({ layers: Schema.Array(Schema.Struct({ name: Schema.Struct({ type: Schema.String, file: Schema.optionalKey(Schema.String), profile: Schema.optionalKey(Schema.NullOr(Schema.String)) }), version: Schema.String, config: Schema.Json })) });

const layersOf = Schema.decodeUnknownOption(Layers);

const realOf = (file: string) => {
  const folder = path.dirname(file);
  return path.join(fs.existsSync(folder) ? fs.realpathSync.native(folder) : folder, path.basename(file));
};

const throughAppServer = (client: LocalClient, { file, launch, expected }: Change, reach: Reach) => async (child: Started) => {
  const { tell, ask } = conversation(child);
  await ask("initialize", { clientInfo: { name: "ownmcp", version }, capabilities: { experimentalApi: true } });
  await tell({ method: "initialized" });
  const layers = Option.getOrUndefined(layersOf(await ask("config/read", { includeLayers: true })))?.layers;
  const user = layers?.find(({ name }) => name.type === "user" && (name.profile ?? null) === null);
  if (user?.name.file === undefined || !(await Effect.runPromise(reach.answers(user.name.file))) || realOf(user.name.file) !== realOf(file)) return;
  const entry = entryIn(client.format, user.config);
  if ((entry === undefined ? undefined : fingerprintOf(entry)) !== expected) return;
  const value = launch === undefined ? { value: null, mergeStrategy: "replace" } : { value: client.entries.stdio(launch), mergeStrategy: "upsert" };
  await ask("config/value/write", { keyPath: client.format.key.join("."), ...value, expectedVersion: user.version });
  await child.stdin.end();
  await child.exited;
};

const isScript = (program: string) => /\.(?:cmd|bat)$/iu.test(program);

export const writerIn =
  (copies: (client: LocalClient) => Effect.Effect<ReadonlyArray<string>>, env: Environment, reach: Reach): Write =>
  (client, change) =>
    Effect.flatMap(copies(client), (found) => Effect.promise(async () => {
      const program = found.find((copy) => !isScript(copy));
      const wait = change.until - Date.now();
      if (program === undefined || wait <= 0) return;
      if (client.writer === "appServer") return during(program, [...signedOut, "app-server"], env, wait, throughAppServer(client, change, reach));
      const { commands } = client;
      if (commands === undefined) return;
      const [, ...args] = change.launch === undefined ? commands.remove : commands.add.stdio(change.launch);
      await during(program, args, { ...env, ...quiet }, wait, async (child) => {
        await child.stdin.end();
        await child.exited;
      });
    })).pipe(Effect.catchDefect(() => Effect.void));

const isDiscovery = Schema.is(Schema.Struct({ supportedVersions: Schema.Array(Schema.String) }));

export const answersItself = ({ command, args }: Launch) =>
  Effect.promise(async () => {
    const meta = { "io.modelcontextprotocol/protocolVersion": protocolRevision, "io.modelcontextprotocol/clientInfo": { name: ownTest, version }, "io.modelcontextprotocol/clientCapabilities": {} };
    const answer = await during(command, args, process.env, ownTestWait, (child) => conversation(child).ask("server/discover", { _meta: meta }));
    return isDiscovery(answer) && answer.supportedVersions.includes(protocolRevision);
  }).pipe(Effect.catchDefect(() => Effect.succeed(false)));
