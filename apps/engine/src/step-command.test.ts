import type { OfferedStep } from "@ownmcp.dev/bridge-sdk/attempt";
import { afterEach, describe, expect, test } from "bun:test";
import { Option } from "effect";
import { openSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type ConnectEngine, connectEngineAt, heldClock, type Reply, scriptedBrowser } from "../test/connect-engine.ts";
import { compiledCommand } from "../test/compiled-command.ts";
import { commandsIn, picksWay, textOf } from "../test/guides.ts";
import { scratch } from "../test/harness.ts";
import { type ChildEnvironment, childEnvironment, testEngine } from "../test/platform-engine.ts";
import { codeStep, pageStep, pinStep, type ScriptedBridge, scriptedBridge, withWays } from "../test/scripted-steps.ts";
import { endsInput, inTerminal } from "../test/terminal.ts";

const canary = "c4nary\u00e4";

const place = { device: "other_device" as const, destination: "Sign-in", action: "Type it.", outcome: "You are signed in." };

const nameStep: OfferedStep = { _tag: "Input", place, fields: [{ name: "name", label: "Name", secret: false }] };

const unlockStep: OfferedStep = { _tag: "Unlock", place, fields: [{ name: "pin", label: "PIN", secret: true }] };

const bothStep: OfferedStep = {
  _tag: "Input",
  place,
  fields: [
    { name: "address", label: "Address", secret: false },
    { name: "password", label: "Password", secret: true },
  ],
};

const proven = { _tag: "Proven" as const, identity: { authority: "relay.example", subject: "ann" } };

const awaited = async (holds: () => boolean) => {
  for (const end = performance.now() + 20_000; performance.now() < end; await Bun.sleep(20)) if (holds()) return;
  throw new Error("The awaited state did not come.");
};

const stepIn = (reply: Reply) => ("state" in reply && reply.state === "step" ? reply.step.id : undefined);

const engines: Array<ConnectEngine> = [];

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
});

const settingOf = async (label: string, clock?: ReturnType<typeof heldClock>) => {
  const [root, home] = [scratch(`${label}-root`), scratch(`${label}-home`)];
  const bridges = new Map<string, ScriptedBridge>();
  const bridgeOf = (integration: string) => {
    const bridge = bridges.get(integration) ?? scriptedBridge();
    bridges.set(integration, bridge);
    return bridge;
  };
  const sources = { of: (integration: string) => (integration.startsWith("site-") ? Option.some(bridgeOf(integration).source) : Option.none()) };
  const engine = await connectEngineAt(root, scriptedBrowser(root), { home, sources, ...(clock === undefined ? {} : { clock: clock.clock }) });
  engines.push(engine);
  let sites = 0;
  const begins = async (step?: OfferedStep) => {
    const site = `site-${(sites += 1)}`;
    const attempt = await engine.start({ integration: site });
    await awaited(() => bridgeOf(site).runs.length > 0);
    const run = bridgeOf(site).last();
    if (step === undefined) return { attempt, run, step: "" };
    run.offers(step);
    for (;;) {
      const reply = await engine.follow(attempt);
      const id = stepIn(reply);
      if (id !== undefined) return { attempt, run, step: id };
      if (!("state" in reply) || reply.state !== "opening") throw new Error(`No step came: ${JSON.stringify(reply)}.`);
      await Bun.sleep(20);
    }
  };
  return { home, env: childEnvironment(home), engine, begins, runOf: (site: string) => bridgeOf(site).runs.at(-1) };
};

type Setting = Awaited<ReturnType<typeof settingOf>>;

type Begun = Awaited<ReturnType<Setting["begins"]>>;

const program = await compiledCommand();

const command = (...args: ReadonlyArray<string>) => [program, "cli", "account", "connect", ...args];

const countsTheRest = 'cat "$0" | { "$@"; printf "\\n<%s:%s>" "$?" "$(wc -c | tr -d " ")"; }';

const fromPipe = async (env: ChildEnvironment, args: ReadonlyArray<string>, bytes: string) => {
  const given = path.join(scratch("piped"), "given");
  writeFileSync(given, bytes);
  const counts = process.platform !== "win32";
  const run = counts ? ["sh", "-c", countsTheRest, given, ...command(...args)] : command(...args);
  const child = Bun.spawn(run, { env, stdin: counts ? "ignore" : new TextEncoder().encode(bytes), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const [line, exit, left] = /\n<(\d+):(\d+)>$/u.exec(out) ?? [];
  return { exitCode: exit === undefined ? code : Number(exit), left: left === undefined ? undefined : Number(left), said: out.replace(line ?? "", "") + err };
};

const fromFile = async (env: ChildEnvironment, args: ReadonlyArray<string>, bytes: string | Uint8Array) => {
  const given = path.join(scratch("redirected"), "given");
  writeFileSync(given, bytes);
  const child = Bun.spawn(command(...args), { env, stdin: openSync(given, "r"), stdout: "pipe", stderr: "pipe" });
  const [out, err, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exitCode, left: undefined, said: out + err };
};

const closed = async (env: ChildEnvironment, args: ReadonlyArray<string>) => {
  const child = Bun.spawn(command(...args), { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exitCode, left: undefined, said: out + err };
};

type From =
  | { readonly pipe: string }
  | { readonly file: string | Uint8Array }
  | { readonly keys: ReadonlyArray<readonly [string, string]> }
  | "closed";

type Row = { readonly step: OfferedStep; readonly input?: "-" | "file"; readonly flag?: true; readonly from: From; readonly exit: number; readonly taken?: Readonly<Record<string, string>>; readonly left?: number };

const namesTheApp = "Enter it in the OwnMCP app.";

const ranRow = async ({ env, begins }: Setting, { step, input, flag, from }: Row) => {
  const { attempt, run, step: id } = await begins(step);
  const record = JSON.stringify({ form: "follow", attempt, step: id });
  const file = path.join(scratch("request"), "request.json");
  writeFileSync(file, record);
  const request = input === undefined ? ["--form", "follow", "--attempt", attempt, "--step", id] : ["--input", input === "-" ? "-" : file];
  const args = [...request, ...(flag === undefined ? [] : ["--secret-stdin"]), "--json"];
  const ending = { over: false };
  const answering = (async () => {
    while (!ending.over && run.answers.length === 0) await Bun.sleep(20);
    run.ends(proven);
  })();
  const before = input === "-" ? record : "";
  const seen = await (async () => {
    if (from === "closed") return closed(env, args);
    if ("pipe" in from) return fromPipe(env, args, before + from.pipe);
    if ("file" in from) return fromFile(env, args, from.file);
    const typed = await inTerminal(command(...args), [...(input === "-" ? ([["", `${record}${endsInput}`]] as const) : []), ...from.keys], env);
    return { exitCode: typed.exitCode, left: undefined, said: typed.screen };
  })();
  const taken = run.answers.map(([, values]) => values);
  ending.over = true;
  await answering;
  return { ...seen, taken };
};

const inParts = async <A, B>(all: ReadonlyArray<A>, work: (one: A) => Promise<B>, atOnce = 4) => {
  const results = new Array<B>();
  const queue = [...all.entries()];
  await Promise.all(
    Array.from({ length: atOnce }, async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) results[next[0]] = await work(next[1]);
    }),
  );
  return results;
};

const typesPin = { keys: [["PIN:", `${canary}\r`]] } as const;
const typesName = { keys: [["Name:", "Ada\r"]] } as const;
const ada = { name: "Ada" };
const pin = { pin: canary };
const secretBytes = Buffer.byteLength(`${canary}\n`);

const rows: Readonly<Record<string, Row>> = {
  "S1 a name at a terminal": { step: nameStep, from: typesName, exit: 0, taken: ada },
  "S2 a name at a terminal after the request": { step: nameStep, input: "-", from: typesName, exit: 0, taken: ada },
  "S3 a name from a pipe": { step: nameStep, from: { pipe: "Ada\nBob\n" }, exit: 0, taken: ada, left: 4 },
  "S4 a name from an empty pipe": { step: nameStep, from: { pipe: "" }, exit: 7, left: 0 },
  "S4 a name from a closed input": { step: nameStep, from: "closed", exit: 7 },
  "S5 a name from a pipe that had the request": { step: nameStep, input: "-", from: { pipe: "" }, exit: 7, left: 0 },
  "S6 a secret at a terminal": { step: pinStep(), from: typesPin, exit: 0, taken: pin },
  "S6 an unlock at a terminal": { step: unlockStep, from: typesPin, exit: 0, taken: pin },
  "S7 a secret at a terminal after the request": { step: pinStep(), input: "-", from: typesPin, exit: 0, taken: pin },
  "S8 a secret from a pipe": { step: pinStep(), from: { pipe: `${canary}\n` }, exit: 7, left: secretBytes },
  "S8 a secret from a closed input": { step: unlockStep, from: "closed", exit: 7 },
  "S9 a secret from a pipe that had the request": { step: pinStep(), input: "-", from: { pipe: "" }, exit: 7, left: 0 },
  "S10 a name at a terminal, the request in a file": { step: nameStep, input: "file", from: typesName, exit: 0, taken: ada },
  "S11 a secret at a terminal, the request in a file": { step: pinStep(), input: "file", from: typesPin, exit: 0, taken: pin },
  "S12 a name from a pipe, the request in a file": { step: nameStep, input: "file", from: { pipe: "Ada\nBob\n" }, exit: 0, taken: ada, left: 4 },
  "S13 a name from an empty pipe, the request in a file": { step: nameStep, input: "file", from: { pipe: "" }, exit: 7, left: 0 },
  "S14 a secret from a pipe, the request in a file": { step: pinStep(), input: "file", from: { pipe: `${canary}\n` }, exit: 7, left: secretBytes },
  "S15 a secret from a pipe with the flag": { step: pinStep(), flag: true, from: { pipe: `${canary}\n` }, exit: 0, taken: pin, left: 0 },
  "S15 a secret that ends with CRLF": { step: unlockStep, flag: true, from: { pipe: `${canary}\r\n` }, exit: 0, taken: pin, left: 0 },
  "S15 a secret without a line break": { step: pinStep(), flag: true, from: { pipe: canary }, exit: 0, taken: pin, left: 0 },
  "S15 a secret with a line break inside": { step: pinStep(), flag: true, from: { pipe: `${canary}\n${canary}\n` }, exit: 0, taken: { pin: `${canary}\n${canary}` }, left: 0 },
  "S15 a secret from a redirected file": { step: pinStep(), flag: true, from: { file: `${canary}\r\n` }, exit: 0, taken: pin },
  "S16 an empty pipe with the flag": { step: pinStep(), flag: true, from: { pipe: "" }, exit: 7, left: 0 },
  "S16 a line break alone with the flag": { step: pinStep(), flag: true, from: { pipe: "\r\n" }, exit: 7, left: 0 },
  "S16 a closed input with the flag": { step: pinStep(), flag: true, from: "closed", exit: 7 },
  "S17 a secret at a terminal with the flag": { step: pinStep(), flag: true, from: typesPin, exit: 0, taken: pin },
  "S18 a name from a pipe with the flag": { step: nameStep, flag: true, from: { pipe: `${canary}\n` }, exit: 7, left: secretBytes },
  "S18 a name at a terminal with the flag": { step: nameStep, flag: true, from: { keys: [["", "Ada\r"]] }, exit: 7 },
  "S20 the flag beside the request on standard input": { step: pinStep(), flag: true, input: "-", from: { pipe: "" }, exit: 2, left: 112 },
  "S20 the flag beside the request in a file": { step: pinStep(), flag: true, input: "file", from: { pipe: `${canary}\n` }, exit: 2, left: secretBytes },
  "two fields at a terminal": { step: bothStep, from: { keys: [["Address:", "ann@example.org\r"], ["Password:", `${canary}\r`]] }, exit: 0, taken: { address: "ann@example.org", password: canary } },
  "two fields from a pipe": { step: bothStep, from: { pipe: `ann@example.org\n${canary}\n` }, exit: 7, left: 16 + secretBytes },
  "two fields from a pipe with the flag": { step: bothStep, flag: true, from: { pipe: `ann@example.org\n${canary}\n` }, exit: 7, left: 16 + secretBytes },
  "two fields pasted at once": { step: bothStep, from: { keys: [["Address:", `ann@example.org\r${canary}\r`]] }, exit: 0, taken: { address: "ann@example.org", password: canary } },
  "a file that is no UTF-8 text": { step: pinStep(), flag: true, from: { file: Uint8Array.of(0x31, 0xff, 0x32) }, exit: 1 },
  "a file over 64 KiB": { step: pinStep(), flag: true, from: { file: "1".repeat(65_537) }, exit: 1 },
};

describe("a follow that names its step", () => {
  test("reads the value by the kind of the step, the terminal and the flag, and shows a secret nowhere", async () => {
    const setting = await settingOf("steps-rows");
    const names = Object.keys(rows);
    const results = await inParts(Object.values(rows), (row) => ranRow(setting, row));
    const seen = Object.fromEntries(names.map((name, at) => [name, results[at]]));
    const counted = process.platform !== "win32";
    expect(Object.fromEntries(Object.entries(seen).map(([name, result]) => [name, { exit: result?.exitCode, taken: result?.taken, left: result?.left, secret: result?.said.includes("c4nary"), flagNamed: result?.exitCode === 7 && result.said.includes("secret-stdin"), app: result?.said.includes(namesTheApp) }]))).toEqual(
      Object.fromEntries(Object.entries(rows).map(([name, { exit, taken, left }]) => [name, { exit, taken: taken === undefined ? [] : [taken], left: counted ? left : undefined, secret: false, flagNamed: false, app: exit === 7 }])),
    );
    expect([...setting.engine.logs, ...setting.engine.replies].filter((line) => line.includes("c4nary"))).toEqual([]);
  }, 240_000);

  test("ends with the code of a sign-in that has ended, also when it ends while the person types, and hands over no value", async () => {
    const { env, begins, engine } = await settingOf("steps-ended");
    const refuses = ({ run }: Begun) => run.ends({ _tag: "Unproven", reason: "Unauthenticated" });
    const ends = { connected: ({ run }: Begun) => run.ends(proven), refused: refuses, cancelled: ({ attempt }: Begun) => engine.cancel(attempt) };
    const isOver = async ({ attempt }: Begun) => {
      for (let reply = await engine.follow(attempt); "state" in reply && (reply.state === "step" || reply.state === "checking"); reply = await engine.follow(attempt)) await Bun.sleep(20);
    };
    const follows = ({ attempt, step }: Begun) => Bun.spawn(command("--form", "follow", "--attempt", attempt, "--step", step, "--json"), { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    const typed = async (child: ReturnType<typeof follows>, { run }: Begun) => {
      void child.stdin.write("Ada\n");
      void child.stdin.end();
      const [exit, reply] = await Promise.all([child.exited, new Response(child.stdout).json()]);
      return [exit, reply, run.answers];
    };
    const ended = Object.values(ends).map(async (end) => {
      const begun = await begins(nameStep);
      await end(begun);
      await isOver(begun);
      return typed(follows(begun), begun);
    });
    const during = await begins(nameStep);
    const child = follows(during);
    await Bun.sleep(2_000);
    refuses(during);
    await isOver(during);
    expect({ ended: await Promise.all(ended), during: await typed(child, during) }).toMatchObject({ ended: [[0, { state: "connected" }, []], [4, { state: "refused" }, []], [5, { state: "cancelled" }, []]], during: [4, { state: "refused" }, []] });
  }, 60_000);

  test("loses a race for the step with an error, and the bridge gets one value", async () => {
    const { env, begins } = await settingOf("steps-race");
    const { attempt, run, step } = await begins(nameStep);
    const args = command("--form", "follow", "--attempt", attempt, "--step", step, "--json");
    const slow = Bun.spawn(args, { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    await Bun.sleep(2_000);
    const quick = Bun.spawn(args, { env, stdin: new TextEncoder().encode("Ada\n"), stdout: "pipe", stderr: "ignore" });
    await awaited(() => run.answers.length > 0);
    void slow.stdin.write("Bob\n");
    void slow.stdin.end();
    const [lost, answer] = await Promise.all([slow.exited, new Response(slow.stdout).json()]);
    run.ends(proven);
    expect({ lost, answer, won: await quick.exited, answers: run.answers }).toEqual({ lost: 1, answer: { error: expect.objectContaining({ _tag: "InputInvalid" }) }, won: 0, answers: [[0, ada]] });
  });

  test("leaves the pipe alone in every other form, for an old step and with an unknown flag", async () => {
    const { env, begins, runOf } = await settingOf("steps-forms");
    const { attempt, run, step } = await begins(pinStep());
    run.offers(pinStep());
    await awaited(() => run.attempt === attempt);
    const { attempt: other } = await begins(codeStep("qr-code"));
    const follow = ["--form", "follow", "--attempt", attempt];
    const calls: ReadonlyArray<readonly [ReadonlyArray<string>, number]> = [
      [follow, 7],
      [[...follow, "--secret-stdin"], 7],
      [["--integration", "site-with-flag", "--secret-stdin"], 7],
      [["--form", "present", "--attempt", attempt, "--secret-stdin"], 7],
      [["--form", "cancel", "--attempt", other, "--secret-stdin"], 5],
      [[...follow, "--step", step, "--secret-stdin"], 1],
      [[...follow, "--step", step, "--values", "x"], 2],
      [[...follow, "--step", step, "--password", "x"], 2],
    ];
    const offers = awaited(() => runOf("site-with-flag") !== undefined).then(() => runOf("site-with-flag")?.offers(pinStep()));
    const seen = await inParts(calls, ([args]) => fromPipe(env, [...args, "--json"], `${canary}\n`));
    await offers;
    const left = process.platform === "win32" ? undefined : secretBytes;
    expect({ seen: seen.map(({ exitCode, left: rest }) => [exitCode, rest]), answers: run.answers }).toEqual({ seen: calls.map(([, code]) => [code, left]), answers: [] });
  }, 60_000);

  test("belongs to the one command that reads a secret", async () => {
    const child = Bun.spawn([process.execPath, ...testEngine, "cli", "status", "show", "--secret-stdin"], { env: childEnvironment(scratch("steps-flag")), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    expect(await child.exited).toBe(2);
  });

  test.skipIf(process.platform === "win32")("gives the terminal back before the bridge answers, so Ctrl-C ends the wait", async () => {
    const { env, begins } = await settingOf("steps-release");
    const { attempt, run, step } = await begins(pinStep());
    const seen = await inTerminal(command("--form", "follow", "--attempt", attempt, "--step", step), [["PIN:", `${canary}\r`], [() => run.answers.length > 0, "\u0003"]], env);
    expect(seen.exitCode).toBe(130);
  }, 60_000);

  test("takes no value in its request", async () => {
    const { env, begins } = await settingOf("steps-request");
    const { attempt, run, step } = await begins(pinStep());
    const seen = await fromPipe(env, ["--input", "-", "--json"], JSON.stringify({ form: "follow", attempt, step, values: { pin: "1" } }));
    expect({ exit: seen.exitCode, answers: run.answers }).toEqual({ exit: 1, answers: [] });
  });
});

describe("a person who picks another way to sign in", () => {
  test("names its id as the guide writes it and gets the first step of that way, from a code, a page and a secret", async () => {
    const written = commandsIn(textOf("local.txt")).filter(picksWay).map((command) => command.split(" ").slice(3));
    const { env, begins } = await settingOf("steps-way");
    const from = { "a code": codeStep("qr-code"), "a page": pageStep(), "a secret": pinStep() };
    const picks = Object.values(from).map(async (first) => {
      const { attempt, run, step } = await begins(withWays(first, "number", "code"));
      const typed: { readonly [word: string]: string } = { ATTEMPT: attempt, STEP: step, ID: "number" };
      const child = fromPipe(env, [...written.flat().map((word) => typed[word] ?? word), "--json"], `${canary}\n`);
      await awaited(() => run.answers.length > 0);
      run.offers(withWays(nameStep, "code"));
      const { exitCode, left, said } = await child;
      return { exitCode, left, state: JSON.parse(said), answers: run.answers };
    });
    const picked = {
      exitCode: 7,
      left: process.platform === "win32" ? undefined : secretBytes,
      state: expect.objectContaining({ state: "step", step: expect.objectContaining({ kind: "input", ways: [{ id: "code", label: "Use the code instead" }] }) }),
      answers: [[0, "way number"] as const],
    };
    expect(await Promise.all(picks)).toEqual([picked, picked, picked]);
  }, 60_000);

  test("gets an error for a way that the step does not offer, without a step and beside a secret, and the step stays open", async () => {
    const { env, begins, engine } = await settingOf("steps-way-wrong");
    const { attempt, run, step } = await begins(withWays(codeStep("qr-code"), "number"));
    const follow = ["--form", "follow", "--attempt", attempt];
    const calls: ReadonlyArray<readonly [ReadonlyArray<string>, number]> = [
      [[...follow, "--step", step, "--way", "other"], 1],
      [[...follow, "--way", "number"], 1],
      [["--form", "present", "--attempt", attempt, "--step", step, "--way", "number"], 1],
      [["--integration", "site-unstarted", "--way", "number"], 1],
      [[...follow, "--step", step, "--way", "number", "--secret-stdin"], 2],
    ];
    const seen = await inParts(calls, ([args]) => closed(env, [...args, "--json"]));
    expect({ exits: seen.map(({ exitCode }) => exitCode), answers: run.answers, open: stepIn(await engine.follow(attempt)) }).toEqual({ exits: calls.map(([, exit]) => exit), answers: [], open: step });
  }, 60_000);
});

describe("the exit of the command", () => {
  test("follows the reply after the value: the next step, the same fields again, the end, and checking after 25 seconds", async () => {
    const clock = heldClock();
    const held = await settingOf("steps-held", clock);
    const answers = async (after: (run: Awaited<ReturnType<Setting["begins"]>>["run"]) => Promise<void> | void) => {
      const { attempt, run, step } = await held.begins(nameStep);
      const child = fromPipe(held.env, ["--form", "follow", "--attempt", attempt, "--step", step, "--json"], "Ada\n");
      await awaited(() => run.answers.length > 0);
      await after(run);
      const { exitCode, said } = await child;
      const reply = JSON.parse(said.split("\n")[0] ?? "");
      return [exitCode, reply.state, reply.step?.kind, reply.step?.refused];
    };
    const next = await answers(async (run) => {
      await Bun.sleep(1_000);
      run.offers(pinStep());
    });
    const again = await answers((run) => run.offers({ ...nameStep, refused: true }));
    const refused = await answers((run) => run.ends({ _tag: "Unproven", reason: "Unauthenticated" }));
    const none = await answers(async () => {
      await awaited(() => clock.due(25) > 0);
      await clock.pass(25);
    });
    expect({ next, again, refused, none }).toEqual({ next: [7, "step", "input", undefined], again: [7, "step", "input", true], refused: [4, "refused", undefined, undefined], none: [7, "checking", "input", undefined] });
  }, 60_000);

  test("after a start is that of the first step, also one that comes after 2 seconds, and of opening after 25 seconds without one", async () => {
    const clock = heldClock();
    const held = await settingOf("steps-start", clock);
    const starts = async (site: string, then: () => Promise<void>) => {
      const child = fromPipe(held.env, ["--integration", site, "--json"], "Ada\n");
      await awaited(() => held.runOf(site) !== undefined);
      await then();
      const { exitCode, said } = await child;
      const reply = JSON.parse(said.split("\n")[0] ?? "");
      return [exitCode, reply.state, reply.step?.kind];
    };
    const late = await starts("site-late", async () => {
      await Bun.sleep(2_000);
      held.runOf("site-late")?.offers(pinStep());
    });
    const never = await starts("site-never", async () => {
      await awaited(() => clock.due(25) > 0);
      await Bun.sleep(1_500);
      await clock.pass(25);
    });
    expect({ late, never }).toEqual({ late: [7, "step", "input"], never: [7, "opening", undefined] });
  }, 60_000);
});
