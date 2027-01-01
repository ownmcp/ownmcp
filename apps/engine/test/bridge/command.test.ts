import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect, Option, Redacted } from "effect";
import { compiledCommand } from "../compiled-command.ts";
import { connectEngineAt, scriptedBrowser } from "../connect-engine.ts";
import { childEnvironment, type ChildEnvironment, childTarget, integration } from "../platform-engine.ts";
import { inFenceFile } from "../saved-accounts.ts";
import { pageStep, scriptedBridge } from "../scripted-steps.ts";
import { endsInput, inTerminal, type Keys } from "../terminal.ts";
import { bridgedEngine } from "./bridged-engine.ts";
import { endsBefore, scratch } from "./folder.ts";
import { bridge } from "./library.ts";
import type { ScriptStep } from "./script-bridge.ts";

const canary = "c4naryä";

const counts = process.platform !== "win32";

const countsTheRest = 'cat "$0" | { "$@"; printf "\\n<%s:%s>" "$?" "$(wc -c | tr -d " ")"; }';

const program = await compiledCommand();

type From = { readonly pipe: string } | { readonly file: string } | { readonly keys: Keys } | "closed";

type Ran = { readonly exit: number; readonly left: number | undefined; readonly said: string };

const spoken = (out: string) => {
  for (const line of out.split("\n").toReversed()) if (line.startsWith("{")) return JSON.parse(line);
  return {};
};

const runs = async (env: ChildEnvironment, args: ReadonlyArray<string>, from: From = "closed"): Promise<Ran> => {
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

const openedPlace = async () => {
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

const named = (attempt: string, step: string) => ["--form", "follow", "--attempt", attempt, "--step", step];

type Row = { readonly step: ScriptStep; readonly input?: "-" | "file"; readonly flag?: true; readonly from: From; readonly exit: number; readonly taken?: Readonly<Record<string, string>>; readonly left?: number };

const ada = { name: "Ada" };
const pin = { pin: canary };
const typesPin = { keys: [["PIN:", `${canary}\r`]] } as const;
const typesName = { keys: [["Name:", "Ada\r"]] } as const;
const secretBytes = Buffer.byteLength(`${canary}\n`);

const rows: Readonly<Record<string, Row>> = {
  "S1": { step: "name", from: typesName, exit: 0, taken: ada },
  "S2": { step: "name", input: "-", from: typesName, exit: 0, taken: ada },
  "S3": { step: "name", from: { pipe: "Ada\nBob\n" }, exit: 0, taken: ada, left: 4 },
  "S4 empty": { step: "name", from: { pipe: "" }, exit: 7, left: 0 },
  "S4 closed": { step: "name", from: "closed", exit: 7 },
  "S5": { step: "name", input: "-", from: { pipe: "" }, exit: 7, left: 0 },
  "S6 input": { step: "pin", from: typesPin, exit: 0, taken: pin },
  "S6 unlock": { step: "unlock", from: typesPin, exit: 0, taken: pin },
  "S7": { step: "pin", input: "-", from: typesPin, exit: 0, taken: pin },
  "S7 unlock": { step: "unlock", input: "-", from: typesPin, exit: 0, taken: pin },
  "S8 pipe": { step: "pin", from: { pipe: `${canary}\n` }, exit: 7, left: secretBytes },
  "S8 closed": { step: "unlock", from: "closed", exit: 7 },
  "S9": { step: "pin", input: "-", from: { pipe: "" }, exit: 7, left: 0 },
  "S10": { step: "name", input: "file", from: typesName, exit: 0, taken: ada },
  "S11": { step: "pin", input: "file", from: typesPin, exit: 0, taken: pin },
  "S12": { step: "name", input: "file", from: { pipe: "Ada\nBob\n" }, exit: 0, taken: ada, left: 4 },
  "S13 empty": { step: "name", input: "file", from: { pipe: "" }, exit: 7, left: 0 },
  "S13 closed": { step: "name", input: "file", from: "closed", exit: 7 },
  "S14 pipe": { step: "pin", input: "file", from: { pipe: `${canary}\n` }, exit: 7, left: secretBytes },
  "S14 closed": { step: "unlock", input: "file", from: "closed", exit: 7 },
  "S15 input, pipe, LF": { step: "pin", flag: true, from: { pipe: `${canary}\n` }, exit: 0, taken: pin, left: 0 },
  "S15 input, pipe, CRLF": { step: "pin", flag: true, from: { pipe: `${canary}\r\n` }, exit: 0, taken: pin, left: 0 },
  "S15 input, pipe, none": { step: "pin", flag: true, from: { pipe: canary }, exit: 0, taken: pin, left: 0 },
  "S15 input, file, LF": { step: "pin", flag: true, from: { file: `${canary}\n` }, exit: 0, taken: pin },
  "S15 input, file, CRLF": { step: "pin", flag: true, from: { file: `${canary}\r\n` }, exit: 0, taken: pin },
  "S15 input, file, none": { step: "pin", flag: true, from: { file: canary }, exit: 0, taken: pin },
  "S15 unlock, pipe, LF": { step: "unlock", flag: true, from: { pipe: `${canary}\n` }, exit: 0, taken: pin, left: 0 },
  "S15 unlock, file, CRLF": { step: "unlock", flag: true, from: { file: `${canary}\r\n` }, exit: 0, taken: pin },
  "S15 break inside": { step: "pin", flag: true, from: { pipe: `${canary}\n${canary}\n` }, exit: 0, taken: { pin: `${canary}\n${canary}` }, left: 0 },
  "S16 empty": { step: "pin", flag: true, from: { pipe: "" }, exit: 7, left: 0 },
  "S16 break alone": { step: "pin", flag: true, from: { pipe: "\n" }, exit: 7, left: 0 },
  "S16 closed": { step: "pin", flag: true, from: "closed", exit: 7 },
  "S17": { step: "pin", flag: true, from: typesPin, exit: 0, taken: pin },
  "S18 pipe": { step: "name", flag: true, from: { pipe: `${canary}\n` }, exit: 7, left: secretBytes },
  "S18 terminal": { step: "name", flag: true, from: { keys: [["", "Ada\r"]] }, exit: 7 },
  "S20 -": { step: "pin", flag: true, input: "-", from: { pipe: "" }, exit: 2, left: 112 },
  "S20 file": { step: "pin", flag: true, input: "file", from: { pipe: `${canary}\n` }, exit: 2, left: secretBytes },
  "two fields typed": { step: "both", from: { keys: [["Address:", "ann@example.org\r"], ["Password:", `${canary}\r`]] }, exit: 0, taken: { address: "ann@example.org", password: canary } },
  "two fields piped": { step: "both", from: { pipe: `ann@example.org\n${canary}\n` }, exit: 7, left: 16 + secretBytes },
};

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

describe("the compiled command and a bridge in its worker", () => {
  test("a follow that names its step", async () => {
    const queue = Object.entries(rows);
    const seen = new Map<string, Awaited<ReturnType<typeof ranRow>>>();
    const four = await Promise.all(Array.from({ length: 4 }, openedPlace));
    await Promise.all(
      four.map(async (place) => {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) seen.set(next[0], await ranRow(place, ...next));
      }),
    );
    expect(Object.fromEntries(Object.keys(rows).map((name) => [name, seen.get(name)]))).toEqual(
      Object.fromEntries(Object.entries(rows).map(([name, { exit, taken, left }]) => [name, { exit, taken: taken === undefined ? [] : [taken], left: counts ? left : undefined, secret: false, flagNamed: false, app: exit === 7, account: exit === 0 ? "string" : undefined }])),
    );
    expect(four.flatMap(({ logs, said }) => [...logs, ...said]).filter((line) => line.includes("c4nary"))).toEqual([]);
  }, 300_000);

  test("every other form leaves the pipe alone and ends with the code of its reply", async () => {
    const place = await openedPlace();
    const { connect, reaches, starts, scripted } = place;
    const piped = { pipe: "Ada\n" };
    const seen: Record<string, unknown> = {};
    const notes = async (row: string, args: ReadonlyArray<string>, from: From = piped) => {
      const { exit, left, reply } = await connect(args, from);
      seen[row] = [exit, reply.state ?? reply.error?._tag, reply.step?.kind, left];
      return reply;
    };
    const follows = (attempt: string) => ["--form", "follow", "--attempt", attempt];
    const cancels = (attempt: string) => ["--form", "cancel", "--attempt", attempt];

    const first = await notes("R2 start", ["--integration", bridge]);
    await notes("S19 start", ["--integration", bridge, "--secret-stdin"]);
    const pinned = await scripted(first.attempt, first.step.id, "pin+code/relay.example/forms");
    await notes("R2 follow", follows(first.attempt));
    await notes("S19 follow", [...follows(first.attempt), "--secret-stdin"]);
    await notes("F8b old step", named(first.attempt, first.step.id));
    await notes("F1 values", [...named(first.attempt, pinned), "--values", "x"]);
    await notes("F1 password", [...named(first.attempt, pinned), "--password", "x"]);
    await notes("F2", ["--input", "-", "--form", "follow"]);
    await notes("F3 two lines", ["--input", "-"], { pipe: `${JSON.stringify({ form: "follow", attempt: first.attempt, step: pinned })}\nAda\n` });
    await notes("F3 values", ["--input", "-"], { pipe: JSON.stringify({ form: "follow", attempt: first.attempt, step: pinned, values: { pin: "1" } }) });
    await notes("next step", [...named(first.attempt, pinned), "--secret-stdin"]);
    const shown = await notes("R2 display", follows(first.attempt));
    await notes("R2 present", ["--form", "present", "--attempt", first.attempt]);
    await notes("S19 present", ["--form", "present", "--attempt", first.attempt, "--secret-stdin"]);
    await notes("F8b display step", named(first.attempt, shown.step.id));
    await notes("S19 cancel", [...cancels(first.attempt), "--secret-stdin"]);
    await notes("R3 cancelled", follows(first.attempt));
    await notes("cancel of an ended attempt", cancels(first.attempt));

    const added = await reaches("name/relay.example/ann");
    await notes("connected", named(added.attempt, added.step));
    const { reply } = await connect(follows(added.attempt));
    await notes("R3 connected", follows(added.attempt));
    await notes("R3 connected, step named", named(added.attempt, added.step));

    const refused = await reaches("name+refuse/relay.example/eve");
    await notes("refused", named(refused.attempt, refused.step));
    await notes("R3 refused", follows(refused.attempt));

    const short = await reaches("short/relay.example/late");
    await Bun.sleep(7_000);
    await notes("R3 expired", follows(short.attempt));

    const other = await reaches("name/relay.example/bob", ["--account", reply.account]);
    await notes("account_mismatch", named(other.attempt, other.step));
    await notes("R3 account_mismatch", follows(other.attempt));
    const unnamed = await reaches("name//");
    await notes("no person proven", named(unnamed.attempt, unnamed.step));
    const same = await reaches("name/relay.example/ann", ["--account", reply.account]);
    await notes("repaired", named(same.attempt, same.step));
    inFenceFile(place.root, `DELETE FROM identity WHERE account = '${reply.account}'`);
    await notes("identity_unverified", ["--account", reply.account]);

    const open = await starts();
    await notes("F8b unknown step", named(open.attempt, "unknown"));
    await notes("cancelled", cancels(open.attempt));
    await notes("unknown integration", ["--integration", "unknown"]);

    const left = counts ? 4 : undefined;
    const none = counts ? 0 : undefined;
    const over = (state: string, exit: number) => [exit, state, undefined, left];
    const failed = (tag: string) => over(tag, 1);
    const takes = (state: string, exit: number) => [exit, state, undefined, none];
    expect(seen).toEqual({
      "R2 start": [7, "step", "input", left],
      "S19 start": [7, "step", "input", left],
      "R2 follow": [7, "step", "input", left],
      "S19 follow": [7, "step", "input", left],
      "F8b old step": failed("InputInvalid"),
      "F1 values": [2, undefined, undefined, left],
      "F1 password": [2, undefined, undefined, left],
      "F2": takes("InputInvalid", 1),
      "F3 two lines": takes("InputInvalid", 1),
      "F3 values": takes("InputInvalid", 1),
      "next step": [7, "step", "display", none],
      "R2 display": [7, "step", "display", left],
      "R2 present": [7, "step", "display", left],
      "S19 present": [7, "step", "display", left],
      "F8b display step": failed("InputInvalid"),
      "S19 cancel": over("cancelled", 5),
      "R3 cancelled": over("cancelled", 5),
      "cancel of an ended attempt": over("cancelled", 5),
      "connected": takes("connected", 0),
      "R3 connected": over("connected", 0),
      "R3 connected, step named": failed("InputInvalid"),
      "refused": takes("refused", 4),
      "R3 refused": over("refused", 4),
      "R3 expired": over("expired", 3),
      "account_mismatch": takes("AccountIdentityMismatch", 1),
      "R3 account_mismatch": failed("AccountIdentityMismatch"),
      "no person proven": takes("SessionUnavailable", 1),
      "repaired": takes("connected", 0),
      "identity_unverified": failed("AccountIdentityUnverified"),
      "F8b unknown step": failed("InputInvalid"),
      "cancelled": over("cancelled", 5),
      "unknown integration": failed("InputInvalid"),
    });
  }, 300_000);

  test("R1: an action on the site ends with 6", async () => {
    const [root, home] = [scratch("command-window"), scratch("command-home")];
    const { source, runs: begun } = scriptedBridge();
    const engine = await connectEngineAt(root, scriptedBrowser(root), { home, sources: { of: (name) => (name === "page" ? Option.some(source) : Option.none()) } });
    endsBefore(root, engine.stop);
    const env = childEnvironment(home);
    const seen = async (args: ReadonlyArray<string>) => {
      const { exit, left, said } = await runs(env, args, { pipe: "Ada\n" });
      const reply = spoken(said);
      return { reply, seen: [exit, reply.state, reply.step?.kind, left] };
    };
    const window = await seen(["--integration", integration]);
    await engine.waits(window.reply.attempt);
    const starting = seen(["--integration", "page"]);
    for (const end = performance.now() + 20_000; begun.length === 0 && performance.now() < end; ) await Bun.sleep(20);
    begun[0]?.offers(pageStep());
    const page = await starting;
    const rest = [];
    for (const { reply } of [window, page]) for (const form of ["follow", "present"]) rest.push((await seen(["--form", form, "--attempt", reply.attempt])).seen);
    const left = counts ? 4 : undefined;
    const [waits, opens] = [[6, "waiting", undefined, left], [6, "step", "browser", left]];
    expect({ page: page.seen, rest }).toEqual({ page: opens, rest: [waits, waits, opens, opens] });
    expect(window.seen).toEqual(waits);
  }, 60_000);

  test("F8a: two follows of one step give the bridge one value", async () => {
    const { env, reaches, got } = await openedPlace();
    const { attempt, step } = await reaches("name/relay.example/race");
    const command = [program, "cli", "account", "connect", ...named(attempt, step), "--json"];
    const slow = Bun.spawn(command, { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    await Bun.sleep(3_000);
    const quick = await runs(env, named(attempt, step), { pipe: "Ada\n" });
    void slow.stdin.write("Bob\n");
    void slow.stdin.end();
    const [exit, answer] = await Promise.all([slow.exited, new Response(slow.stdout).json()]);
    expect({ quick: quick.exit, exit, answer, got: got() }).toEqual({ quick: 0, exit: 1, answer: { error: expect.objectContaining({ _tag: "InputInvalid" }) }, got: [ada] });
  }, 60_000);

  test("F4, F6 and F7: an engine that is not there or not safe", async () => {
    const start = ["--integration", bridge];
    const piped = { pipe: "Ada\n" };
    const left = counts ? 4 : undefined;
    const alone = await runs(childEnvironment(scratch("command-alone")), start, piped);
    expect({ exit: alone.exit, left: alone.left, reply: spoken(alone.said) }).toEqual({ exit: 1, left, reply: { error: { _tag: "DesktopAppNotRunning", code: "desktop_app_not_running" } } });
    if (!counts) return;
    const closed = scratch("command-closed");
    const target = childTarget(closed);
    if (target.kind !== "socket") throw new Error("The endpoint is no socket.");
    mkdirSync(target.directory, { recursive: true });
    chmodSync(target.directory, 0o000);
    const unsafe = await runs(childEnvironment(closed), start, piped);
    chmodSync(target.directory, 0o700);
    expect({ exit: unsafe.exit, left: unsafe.left, reply: spoken(unsafe.said) }).toEqual({ exit: 5, left, reply: { error: { _tag: "EndpointUnsafe" } } });
    const long = path.join(scratch("command-long"), "h".repeat(110));
    mkdirSync(long);
    const unavailable = await runs(childEnvironment(long), start, piped);
    expect({ exit: unavailable.exit, left: unavailable.left, reply: spoken(unavailable.said) }).toEqual({ exit: 7, left, reply: { error: { _tag: "EndpointUnavailable" } } });
  }, 60_000);
});
