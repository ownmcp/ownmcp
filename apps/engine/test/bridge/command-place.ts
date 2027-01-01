import { expect } from "bun:test";
import { openSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect, Redacted } from "effect";
import { compiledCommand } from "../compiled-command.ts";
import { childEnvironment, type ChildEnvironment } from "../platform-engine.ts";
import { endsInput, inTerminal, type Keys } from "../terminal.ts";
import { bridgedEngine } from "./bridged-engine.ts";
import { scratch } from "./folder.ts";
import { bridge } from "./library.ts";
import type { ScriptStep } from "./script-bridge.ts";

export const canary = "c4naryä";

export const counts = process.platform !== "win32";

const countsTheRest = 'cat "$0" | { "$@"; printf "\\n<%s:%s>" "$?" "$(wc -c | tr -d " ")"; }';

export const program = await compiledCommand();

export type From = { readonly pipe: string } | { readonly file: string } | { readonly keys: Keys } | "closed";

type Ran = { readonly exit: number; readonly left: number | undefined; readonly said: string };

export const spoken = (out: string) => {
  for (const line of out.split("\n").toReversed()) if (line.startsWith("{")) return JSON.parse(line);
  return {};
};

export const runs = async (env: ChildEnvironment, args: ReadonlyArray<string>, from: From = "closed"): Promise<Ran> => {
  const command = [program, "cli", "account", "connect", ...args, "--json"];
  if (from !== "closed" && "keys" in from) {
    const { exitCode, screen } = await inTerminal(command, from.keys, env);
    return { exit: exitCode, left: undefined, said: screen };
  }
  const given = path.join(scratch("given"), "given");
  const bytes = from === "closed" ? "" : "pipe" in from ? from.pipe : from.file;
  writeFileSync(given, bytes);
  const counted = counts && from !== "closed" && "pipe" in from;
  const stdin = from === "closed" || counted ? "ignore" : "pipe" in from ? new TextEncoder().encode(bytes) : openSync(given, "r");
  const child = Bun.spawn(counted ? ["sh", "-c", countsTheRest, given, ...command] : command, { env, stdin, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const [line = "", exit, left] = /\n<(\d+):(\d+)>$/u.exec(out) ?? [];
  return { exit: exit === undefined ? code : Number(exit), left: left === undefined ? undefined : Number(left), said: out.replace(line, "") + err };
};

export const openedPlace = async () => {
  const home = scratch("command-home");
  const engine = await bridgedEngine({ integrations: [], home, entry: { bridge: "script" } });
  const env = childEnvironment(home);
  const said: Array<string> = [];
  const connect = async (args: ReadonlyArray<string>, from?: From) => {
    const ran = await runs(env, args, from);
    said.push(ran.said);
    return { ...ran, reply: spoken(ran.said) };
  };
  const scripted = async (attempt: string, step: string, script: string) => {
    await Effect.runPromise(engine.person.answer(attempt, step, { script: Redacted.make(script) }));
    for (const deadline = performance.now() + 20_000; performance.now() < deadline; await Bun.sleep(20)) {
      const seen = await Effect.runPromise(Effect.option(engine.connects.follow(attempt)));
      if (seen._tag === "None") return "";
      const { value } = seen;
      if (value.state === "step" && value.step.id !== step) return value.step.id;
      if (!["step", "checking", "opening"].includes(value.state)) return "";
    }
    throw new Error("The script offered no step.");
  };
  const starts = async (target: ReadonlyArray<string> = ["--integration", bridge]) => {
    const { exit, reply } = await connect(target);
    if (exit !== 7 || reply.state !== "step") throw new Error(`The start ended with ${exit}: ${JSON.stringify(reply)}.`);
    return { attempt: String(reply.attempt), asked: String(reply.step.id) };
  };
  const reaches = async (script: string, target?: ReadonlyArray<string>) => {
    const { attempt, asked } = await starts(target);
    return { attempt, asked, step: await scripted(attempt, asked, script) };
  };
  const got = () => engine.notes().flatMap((line) => (line.startsWith("got ") ? [JSON.parse(line.slice(4))] : []));
  return { ...engine, env, connect, starts, scripted, reaches, got, said };
};

type Place = Awaited<ReturnType<typeof openedPlace>>;

export const named = (attempt: string, step: string) => ["--form", "follow", "--attempt", attempt, "--step", step];

export type Row = { readonly step: ScriptStep; readonly input?: "-" | "file"; readonly flag?: true; readonly from: From; readonly exit: number; readonly taken?: Readonly<Record<string, string>>; readonly left?: number };

export const ada = { name: "Ada" };
export const pin = { pin: canary };
export const typesPin = { keys: [["PIN:", `${canary}\r`]] } as const;
export const typesName = { keys: [["Name:", "Ada\r"]] } as const;
export const secretBytes = Buffer.byteLength(`${canary}\n`);

const ranRow = async (place: Place, name: string, { step: kind, input, flag, from }: Row) => {
  const { attempt, step } = await place.reaches(`${kind}/relay.example/${name}`);
  const before = place.got().length;
  const record = JSON.stringify({ form: "follow", attempt, step });
  const file = path.join(scratch("request"), "request.json");
  writeFileSync(file, record);
  const args = [...(input === undefined ? named(attempt, step) : ["--input", input === "-" ? "-" : file]), ...(flag === undefined ? [] : ["--secret-stdin"])];
  const given: From = input !== "-" || from === "closed" || "file" in from ? from : "pipe" in from ? { pipe: record + from.pipe } : { keys: [["", `${record}${endsInput}`], ...from.keys] };
  const { exit, left, said, reply } = await place.connect(args, given);
  const taken = place.got().slice(before);
  if (exit !== 0) await place.connect(["--form", "cancel", "--attempt", attempt]);
  return { exit, taken, left, secret: said.includes("c4nary"), flagNamed: exit === 7 && said.includes("secret-stdin"), app: said.includes("Enter it in the OwnMCP app."), account: reply.state === "connected" ? typeof reply.account : undefined };
};

export const seesRows = async (rows: Readonly<Record<string, Row>>) => {
  const queue = Object.entries(rows);
  const seen = new Map<string, Awaited<ReturnType<typeof ranRow>>>();
  const places = await Promise.all(Array.from({ length: 4 }, openedPlace));
  await Promise.all(
    places.map(async (place) => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) seen.set(next[0], await ranRow(place, ...next));
    }),
  );
  expect(Object.fromEntries(Object.keys(rows).map((name) => [name, seen.get(name)]))).toEqual(
    Object.fromEntries(Object.entries(rows).map(([name, { exit, taken, left }]) => [name, { exit, taken: taken === undefined ? [] : [taken], left: counts ? left : undefined, secret: false, flagNamed: false, app: exit === 7, account: exit === 0 ? "string" : undefined }])),
  );
  expect(places.flatMap(({ logs, said }) => [...logs, ...said]).filter((line) => line.includes("c4nary"))).toEqual([]);
};
