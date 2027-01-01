import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { Option } from "effect";
import { connectEngineAt, scriptedBrowser } from "../connect-engine.ts";
import { childEnvironment, childTarget, integration } from "../platform-engine.ts";
import { inFenceFile } from "../saved-accounts.ts";
import { pageStep, scriptedBridge } from "../scripted-steps.ts";
import { ada, counts, type From, named, openedPlace, program, runs, spoken } from "./command-place.ts";
import { endsBefore, scratch } from "./folder.ts";
import { bridge } from "./library.ts";

describe("the compiled command and a bridge in its worker", () => {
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
      "R3 connected, step named": over("connected", 0),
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

  test("F8a: two follows of one step give the bridge the value of the quick one, and the slow one reads the end", async () => {
    const { env, reaches, got } = await openedPlace();
    const { attempt, step } = await reaches("name/relay.example/race");
    const command = [program, "cli", "account", "connect", ...named(attempt, step), "--json"];
    const slow = Bun.spawn(command, { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    await Bun.sleep(3_000);
    const quick = await runs(env, named(attempt, step), { pipe: "Ada\n" });
    void slow.stdin.write("Bob\n");
    void slow.stdin.end();
    const [exit, answer] = await Promise.all([slow.exited, new Response(slow.stdout).json()]);
    expect({ quick: quick.exit, exit, answer, got: got() }).toEqual({ quick: 0, exit: 0, answer: expect.objectContaining({ state: "connected", attempt }), got: [ada] });
  }, 60_000);

  test("R4 and AttemptActive: a start that names its attempt leaves the pipe alone and ends with the code of that sign-in", async () => {
    const { connect, scripted, got } = await openedPlace();
    const [mine, other] = [Bun.randomUUIDv7(), Bun.randomUUIDv7()];
    const starts = (attempt: string) => ["--integration", bridge, "--attempt", attempt];
    const seen = async (args: ReadonlyArray<string>) => {
      const { exit, left, reply } = await connect(args, { pipe: "Ada\n" });
      return [exit, reply.state ?? reply.error?._tag, reply.attempt, left];
    };
    const { reply } = await connect(starts(mine));
    await scripted(mine, reply.step.id, "name/relay.example/again");
    const calls = [starts(mine), starts(other), ["--form", "cancel", "--attempt", mine], starts(mine), starts(other)];
    const rows = [];
    for (const args of calls) rows.push(await seen(args));
    const left = counts ? 4 : undefined;
    const [refused, over] = [
      [1, "AttemptActive", undefined, left],
      [5, "cancelled", mine, left],
    ];
    expect({ rows, got: got() }).toEqual({ rows: [[7, "step", mine, left], refused, over, over, refused], got: [] });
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
