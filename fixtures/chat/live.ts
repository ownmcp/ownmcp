import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { ChatError, type Network, RequestRefused } from "@ownmcp.dev/bridge-sdk";
import { type ShownCode, type SignIn, StepId, WaitEnded } from "@ownmcp.dev/bridge-sdk/attempt";
import { allowsRequest, type Capabilities } from "@ownmcp.dev/bridge-sdk/capabilities";
import type { BridgeEvent, Change, Connection } from "@ownmcp.dev/bridge-sdk/connect";
import { KeyUnread, type SessionStore } from "@ownmcp.dev/bridge-sdk/session-store";
import { Clock, Data, Deferred, Duration, Effect, Exit, Option, Schema, type Scope, Stream } from "effect";
import { type BridgeCase, BridgeCases } from "./case.ts";
import { lackingIn, type Library, mostItems, openedRecording, openRecording, reasons, type Rules } from "./recording.ts";

const mostTimes = 3;

const mostCount = 99_999;

const spareTime = "5 seconds";

const settledMillis = 100;

export type Shown = "flag" | "count" | { readonly codes: ReadonlyArray<string> };

export type Facts = Readonly<Record<string, boolean | number | string | ReadonlyArray<boolean | number | string>>>;

export interface Action {
  readonly title: string;
  readonly does: string;
  readonly cases?: ReadonlyArray<string>;
  readonly shows?: Readonly<Record<string, Shown>>;
  readonly proves?: (facts: Facts) => boolean;
  readonly repeats?: (facts: Facts) => boolean;
}

export interface Terminal {
  readonly isTerminal: boolean;
  readonly ask: (question: string, signal: AbortSignal) => Promise<string>;
  readonly show: (code: ShownCode) => void;
  readonly tell: (line: string) => void;
  readonly atEnd: (lines: () => ReadonlyArray<string>) => void;
  readonly leaving: AbortSignal;
}

const reasonsToStop = {
  no_terminal: "This program needs a person at a terminal.",
  session_file: "The session stays in memory, so this program takes no file.",
  git_checkout: "The folder for temporary files is inside a Git checkout.",
  prints_requests: "BUN_CONFIG_VERBOSE_FETCH prints each request. Start without it.",
  no_account: "The program needs the names of two accounts.",
  no_session: "No account is signed in.",
  other_account: "Another account than the named one signed in.",
  other_second_account: "The code came from another account than the typed second one, or that one was typed wrong.",
  wrong_numbers: "The program needs two different phone numbers with their country code.",
  nobody_scanned: "No sign-in ended in time.",
  left: "The run ended before its last step.",
  warned: "The service gave a warning, so the run is over.",
  terminal_closed: "The terminal closed.",
} as const;

export class Stopped extends Data.TaggedError("Stopped")<{ readonly why: keyof typeof reasonsToStop }> {}

type Held = ReturnType<ReturnType<typeof openRecording>["begin"]>;

export interface Note {
  readonly service: Held["service"];
  readonly event: Held["event"];
  readonly step: Held["step"];
  readonly answer: Held["answer"];
}

const itemShown = (shown: Shown, fact: unknown) => {
  if (shown === "flag") return typeof fact === "boolean" ? fact : "unlisted";
  if (shown === "count") return typeof fact === "number" && Math.abs(fact) <= mostCount ? Math.round(fact * 10) / 10 : "unlisted";
  return shown.codes.find((code) => code === fact) ?? "unlisted";
};

export const factsShown = (shows: Readonly<Record<string, Shown>>, facts: Facts) =>
  Object.fromEntries(
    Object.entries(shows).flatMap(([name, shown]) => {
      if (!Object.hasOwn(facts, name)) return [];
      const fact = facts[name];
      return [[name, Array.isArray(fact) ? fact.slice(0, mostItems).map((item) => itemShown(shown, item)) : itemShown(shown, fact)]];
    }),
  );

const failures = { codes: [...reasons, "WaitEnded", "DownloadStopped", "WriterRetired", "KeyUnread", ...Object.keys(reasonsToStop)] };

const nameOf = (error: unknown) => {
  if (ChatError.isChatError(error)) return error.reason._tag;
  if (error instanceof Stopped) return error.why;
  return typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : "";
};

export interface RunParts {
  readonly terminal: Terminal;
  readonly platform: string;
  readonly library: Library;
  readonly rules: Rules;
  readonly cases: ReadonlyArray<BridgeCase>;
  readonly place: string;
  readonly save: (text: string) => void;
  readonly failed?: { readonly codes: ReadonlyArray<string>; readonly codeOf: (error: unknown) => string | undefined };
}

export type Run = Effect.Success<ReturnType<typeof openRun>>;

const openGate = (tell: Terminal["tell"]) => {
  const warned = Deferred.makeUnsafe<never, Stopped>();
  const closing = new AbortController();
  const sockets = new Set<WebSocket>();
  let isExpected: (sign: string) => boolean = () => false;
  let isWarned = false;

  const check = () => {
    if (closing.signal.aborted) throw new TypeError("The run sends nothing more.");
  };

  const warns = (sign: string) => {
    if (closing.signal.aborted) return;
    closing.abort();
    for (const socket of sockets) socket.close();
    if (isExpected(sign)) return;
    isWarned = true;
    tell(`  A warning: ${sign}. The network of this run is closed, and nothing more goes out.`);
    Deferred.doneUnsafe(warned, Effect.fail(new Stopped({ why: "warned" })));
  };

  const guarded = ({ fetch, webSocket }: Network): Network => ({
    fetch: async (input, init) => {
      check();
      const held = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      return fetch(input, { ...init, signal: AbortSignal.any([...(held ? [held] : []), closing.signal]) });
    },
    webSocket: (address, options) => {
      check();
      const socket = webSocket(address, options);
      sockets.add(socket);
      socket.addEventListener("close", () => void sockets.delete(socket));
      return socket;
    },
  });

  return {
    warned: Deferred.await(warned),
    untilWarned: Effect.suspend(() => (isWarned ? Effect.never : Effect.void)),
    gate: { warns, guarded, expects: (signs: (sign: string) => boolean) => void (isExpected = signs), isClosed: () => closing.signal.aborted },
  };
};

const openRun = ({ terminal, platform, library, rules, cases, place, save, failed }: RunParts) =>
  Effect.gen(function* () {
    if (!terminal.isTerminal) return yield* new Stopped({ why: "no_terminal" });
    const clock = yield* Clock.Clock;
    const now = () => clock.currentTimeMillisUnsafe();
    const known = { platform, library, rules, cases: new Set(cases.map(({ id }) => id)) };
    const recorder = openRecording({ platform, library, rules, now });
    const begun = new Set<string>();
    let noting: ReadonlyArray<Held> = [];
    let lost = 0;
    const { warned, untilWarned, gate } = openGate(terminal.tell);

    const tell = (line: string) => Effect.sync(() => terminal.tell(line));
    const typed = (question: string) => Effect.map(Effect.promise((signal) => terminal.ask(question, signal)), (answer) => answer.trim());
    const asked = (question: string) => Effect.andThen(untilWarned, Effect.tap(typed(question), () => untilWarned));
    const sees = (question: string) => asked(`${question} Type yes or no.`).pipe(Effect.map((answer) => answer.toLowerCase()), Effect.repeat({ until: (answer) => answer === "yes" || answer === "no" }), Effect.map((answer) => answer === "yes"));

    const each = (write: (held: Held) => void) => {
      for (const held of noting) {
        try {
          write(held);
        } catch {
          lost += 1;
        }
      }
    };
    const note: Note = {
      service: (tag, seen) => each((held) => held.service(tag, seen)),
      event: (event) => each((held) => held.event(event)),
      step: (step) => each((held) => held.step(step)),
      answer: (answer) => each((held) => held.answer(answer)),
    };

    const opened = () => openedRecording(recorder.text(), known);
    const lacksOf = (id: string) => {
      const bridgeCase = cases.find((held) => held.id === id);
      return bridgeCase === undefined ? ["the platform has no such case"] : lackingIn(opened().recording?.cases[id] ?? [], bridgeCase);
    };

    const failureOf = (error: unknown) => {
      const code = failed?.codeOf(error);
      return code === undefined ? itemShown(failures, nameOf(error)) : itemShown(failed ?? failures, code);
    };

    const drop = (ids: ReadonlyArray<string>) => {
      for (const id of ids) recorder.begin(id);
    };

    const action = Effect.fnUntraced(function* <A, E>({ title, does, cases: ids = [], shows = {}, proves, repeats = () => true }: Action, run: Effect.Effect<readonly [Facts, A], E, Scope.Scope>) {
      yield* untilWarned;
      yield* tell(`\n${title}\n  ${does}`);
      let result = Option.none<A>();
      for (let time = 1; time <= mostTimes; time += 1) {
        const isFirst = time === 1;
        if ((yield* asked(isFirst ? "Type OK to do this. Anything else leaves it out." : "Type OK to do it once more. Anything else goes on.")) !== "OK") {
          if (isFirst) yield* tell("  Left out.");
          break;
        }
        const open = ids.filter((id) => !begun.has(id) || lacksOf(id).length > 0);
        for (const id of open) begun.add(id);
        noting = open.map((id) => recorder.begin(id));
        lost = 0;
        const from = now();
        const end = yield* Effect.exit(Effect.scoped(run)).pipe(
          Effect.tap(() => untilWarned),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              noting = [];
              drop(open);
            }),
          ),
        );
        noting = [];
        const seconds = Math.round((now() - from) / 100) / 10;
        const isProven = proves === undefined || (Exit.isSuccess(end) && proves(end.value[0]));
        if (!isProven) drop(open);
        const facts = Exit.isSuccess(end) ? factsShown(shows, end.value[0]) : { failed: failureOf(Option.getOrUndefined(Exit.findErrorOption(end))) };
        yield* tell(`  ${JSON.stringify({ ...facts, seconds, ...(lost === 0 ? {} : { rowsLost: Math.min(lost, mostCount) }) })}`);
        if (Exit.isSuccess(end)) result = Option.some(end.value[1]);
        const lacks = ids.map((id) => [id, lacksOf(id)] as const);
        for (const [id, why] of lacks) yield* tell(`  ${id}: ${why.length === 0 ? "recorded" : isProven ? why.join(", ") : "this step did not show it"}`);
        if (lacks.every(([, why]) => why.length === 0) || !repeats(Exit.isSuccess(end) ? end.value[0] : facts)) break;
      }
      return result;
    });

    const keep = Effect.gen(function* () {
      const text = recorder.text();
      const { recording, problems } = opened();
      if (recording === undefined || Object.keys(recording.cases).length === 0) return yield* tell("\nThe run recorded nothing.");
      if (problems.length > 0) return yield* tell("\nThe recording does not pass its own check, so it is dropped.");
      yield* tell(`\n${text}`);
      yield* tell(`The lines above are the whole recording. Recorded cases: ${Object.keys(recording.cases).filter((id) => lacksOf(id).length === 0).length} of ${Object.keys(recording.cases).length}.`);
      if ((yield* typed(`Type SAVE to write these ${text.split("\n").length - 1} lines to ${place}. Anything else drops them.`)) !== "SAVE") return yield* tell("Nothing is saved.");
      yield* Effect.sync(() => save(text));
      yield* tell("Saved.");
    });

    return { tell, asked, sees, note, action, drop, keep, gate, warned };
  });

const leaves = ({ leaving }: Pick<Terminal, "leaving">) =>
  Effect.callback<never, Stopped>((resume) => {
    const end = () => resume(Effect.fail(new Stopped({ why: "left" })));
    if (leaving.aborted) return end();
    leaving.addEventListener("abort", end, { once: true });
    return Effect.sync(() => leaving.removeEventListener("abort", end));
  });

export const recordedRun = <E>(parts: RunParts, run: (held: Run) => Effect.Effect<void, E, Scope.Scope>) =>
  Effect.gen(function* () {
    const held = yield* openRun(parts);
    const end = yield* Effect.exit(Effect.raceFirst(Effect.raceFirst(leaves(parts.terminal), held.warned), Effect.scoped(run(held))));
    yield* held.keep;
    return yield* end;
  });

export const casesOf = (folder: string) => Schema.decodeUnknownSync(BridgeCases)(JSON.parse(readFileSync(path.join(import.meta.dir, "..", "conformance", folder, "cases.json"), "utf8")));

export const sessionInMemory = (rows = new Map<string, Uint8Array>()): SessionStore => ({
  get: (key) => Effect.sync(() => Option.fromUndefinedOr(rows.get(key))),
  keys: (prefix) => Effect.sync(() => [...rows.keys()].filter((key) => key.startsWith(prefix))),
  transact: (reads, merge) =>
    Effect.suspend(() => {
      const { set = new Map<string, Uint8Array>(), remove = [], result } = merge(new Map([...rows].filter(([key]) => reads.includes(key))));
      const unread = [...set.keys(), ...remove].find((key) => !reads.includes(key));
      if (unread !== undefined) return Effect.fail(new KeyUnread({ key: unread }));
      for (const key of remove) rows.delete(key);
      for (const [key, value] of set) rows.set(key, new Uint8Array(value));
      return Effect.succeed(result);
    }),
});

export const declaredNetwork = ({ requests }: Pick<Capabilities, "requests">, { fetch, webSocket }: Network): Network => {
  const check = (method: string, address: string) => {
    if (!allowsRequest(requests, { method, address })) throw new RequestRefused({ origin: new URL(address).origin });
  };
  return {
    fetch: async (input, init) => {
      const request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
      check(request.method, request.url);
      return fetch(request, { redirect: "manual" });
    },
    webSocket: (address, options) => {
      check("GET", address);
      return webSocket(address, options);
    },
  };
};

export const shownCodes = ({ show }: Pick<Terminal, "show">, { step: noteStep }: Pick<Note, "step">) => {
  const shown = { codes: 0, texts: 0 };
  let current: Deferred.Deferred<never, WaitEnded> | undefined;
  const end = (cause: WaitEnded["cause"]) => current !== undefined && Deferred.doneUnsafe(current, Effect.fail(new WaitEnded({ stepId: StepId.make("shown"), cause })));
  const offer = ((step) =>
    Effect.gen(function* () {
      end("replaced");
      const wait = Deferred.makeUnsafe<never, WaitEnded>();
      current = wait;
      noteStep(step);
      if (step._tag !== "Display") return yield* new WaitEnded({ stepId: StepId.make("shown"), cause: "refused" });
      shown["qr" in step.code ? "codes" : "texts"] += 1;
      yield* Effect.sync(() => show(step.code));
      if (step.expiresAt === undefined) return yield* Deferred.await(wait);
      const left = step.expiresAt.epochMilliseconds - (yield* Clock.currentTimeMillis);
      const over = Effect.sleep(Math.max(0, left)).pipe(Effect.andThen(Effect.sleep(spareTime)), Effect.andThen(Effect.fail(new WaitEnded({ stepId: StepId.make("shown"), cause: "expired" }))));
      return yield* Effect.raceFirst(Deferred.await(wait), over);
    })) as SignIn["offer"];
  return { offer, shown };
};

export const openPace = (pause: Duration.Input, tell: (line: string) => Effect.Effect<void>) => {
  let last: number | undefined;
  return <A, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const left = last === undefined ? 0 : last + Duration.toMillis(pause) - (yield* Clock.currentTimeMillis);
      if (left > 0) {
        yield* tell(`  Waits ${Math.ceil(left / 1000)} seconds first, as a person would.`);
        yield* Effect.sleep(left);
      }
      return yield* work;
    }).pipe(Effect.ensuring(Effect.map(Clock.currentTimeMillis, (at) => void (last = at))));
};

type IsOurs = (id: string) => boolean;

const placeOf = (change: Change) => {
  switch (change._tag) {
    case "MessageCreated":
      return change.message.thread.id;
    case "ThreadUpdated":
      return change.info.thread.id;
    case "PersonUpdated":
      return change.person.id;
    default:
      return "thread" in change ? change.thread?.id : undefined;
  }
};

export const ofOurs = (event: BridgeEvent, isOurs: IsOurs): BridgeEvent | undefined => {
  const isNamed = (id: string | undefined) => id !== undefined && isOurs(id);
  switch (event._tag) {
    case "Batch": {
      const changes = event.changes.filter((change) => isNamed(placeOf(change)));
      return changes.length === 0 ? undefined : { ...event, changes };
    }
    case "AliasFound":
      return isOurs(event.alias.from) || isOurs(event.alias.to) ? event : undefined;
    case "PostLinked":
      return isOurs(event.posted.thread.id) ? event : undefined;
    case "PostUpdated":
      return isOurs(event.update.thread.id) ? event : undefined;
    case "SyncGap":
      return event.thread === undefined || isOurs(event.thread.id) ? event : undefined;
    default:
      return event;
  }
};

export const openLog = <A>() => {
  const held: Array<A> = [];
  const waiting = new Set<() => void>();
  const push = (item: A) => {
    held.push(item);
    for (const wake of waiting) wake();
  };
  const found = <B>(pick: (item: A) => B | undefined, { since = 0, count = 1, within }: { readonly since?: number; readonly count?: number; readonly within: Duration.Input }) => {
    const all = () => held.slice(since).flatMap((item) => [pick(item)].filter((each) => each !== undefined)).slice(0, count);
    const enough = Effect.callback<void>((resume) => {
      const look = () => {
        if (all().length < count) return;
        waiting.delete(look);
        resume(Effect.void);
      };
      waiting.add(look);
      look();
      return Effect.sync(() => void waiting.delete(look));
    });
    return Effect.map(Effect.timeoutOption(enough, within), all);
  };
  return { push, found, mark: () => held.length };
};

interface Watcher {
  readonly isOurs: IsOurs;
  readonly push: (event: BridgeEvent) => void;
  readonly tell: Terminal["tell"];
  readonly warns: (sign: string) => void;
}

export const notedConnection = (connection: Connection, { event: noteEvent, answer }: Pick<Note, "event" | "answer">, { isOurs, push, tell, warns }: Watcher): Connection => {
  const { history, post, edit, delete: remove } = connection;
  const noted = <Request, A extends Parameters<Note["answer"]>[0], E>(call: (request: Request) => Effect.Effect<A, E>) => (request: Request) => Effect.tap(call(request), (given) => Effect.sync(() => answer(given)));
  return {
    ...connection,
    events: Stream.tap(connection.events, (event) =>
      Effect.sync(() => {
        const ours = ofOurs(event, isOurs);
        if (ours === undefined) return;
        noteEvent(ours);
        push(ours);
        if (event._tag !== "Health" || event.state === "ready" || event.state === "disconnected") return;
        tell(`  The connection says: ${event.state}.`);
        warns(event.state);
      }),
    ),
    ...(history === undefined ? {} : { history: noted(history) }),
    ...(post === undefined ? {} : { post: noted(post) }),
    ...(edit === undefined ? {} : { edit: noted(edit) }),
    ...(remove === undefined ? {} : { delete: noted(remove) }),
  };
};

export const isInCheckout = (folder: string) => {
  for (let at = realpathSync(folder); ; at = path.dirname(at)) {
    if (existsSync(path.join(at, ".git"))) return true;
    if (path.dirname(at) === at) return false;
  }
};

export const temporaryFolder = (parent = tmpdir()) =>
  Effect.acquireRelease(
    Effect.suspend(() => {
      if (isInCheckout(parent)) return Effect.fail(new Stopped({ why: "git_checkout" }));
      const folder = mkdtempSync(path.join(parent, "ownmcp-live-"));
      const remove = () => rmSync(folder, { recursive: true, force: true });
      process.once("exit", remove);
      return Effect.succeed({ folder, remove });
    }),
    ({ remove }) =>
      Effect.sync(() => {
        remove();
        process.off("exit", remove);
      }),
  ).pipe(Effect.map(({ folder }) => folder));

export const recordingIn = (folder: string, platform: string) => {
  const name = (place: number): string => (existsSync(path.join(folder, `${platform}-${place}.json`)) ? name(place + 1) : `${platform}-${place}.json`);
  const place = path.join(folder, name(1));
  return {
    place: path.relative(process.cwd(), place),
    save: (text: string) => {
      mkdirSync(folder, { recursive: true });
      writeFileSync(place, text, { flag: "wx" });
    },
  };
};

const whiteOnBlack = (line: string) => `\u001b[97;40m${line}\u001b[0m`;

const silenced = ["debug", "dir", "error", "info", "log", "table", "trace", "warn"] as const;

export const startLive = async <E>(draw: (qr: string) => string, run: (terminal: Terminal) => Effect.Effect<void, E | Stopped>): Promise<never> => {
  const write = (line: string) => void process.stdout.write(`${line}\n`);
  const last: Array<() => ReadonlyArray<string>> = [];
  const tellTheLast = () => {
    for (const lines of last) for (const line of lines()) write(line);
  };
  const leave = (why: string): never => {
    try {
      tellTheLast();
      process.stderr.write(`${why}\n`);
    } finally {
      process.exit(1);
    }
  };
  const isStopped = (error: unknown): error is Stopped => error instanceof Stopped;
  for (const name of silenced) console[name] = () => {};
  process.on("uncaughtException", () => leave("The program failed."));
  process.on("unhandledRejection", () => write("  A call of the library failed in the background."));
  if (process.argv.length > 2) leave(reasonsToStop.session_file);
  if (process.env["BUN_CONFIG_VERBOSE_FETCH"] !== undefined) leave(reasonsToStop.prints_requests);
  const isTerminal = process.stdin.isTTY === true && process.stdout.isTTY === true;
  if (!isTerminal) leave(reasonsToStop.no_terminal);
  const lines = createInterface({ input: process.stdin, output: process.stdout, historySize: 0 });
  const [leaving, closing] = [new AbortController(), new AbortController()];
  const closes = () => (closing.signal.aborted ? leave(reasonsToStop.terminal_closed) : closing.abort());
  const interrupts = () => {
    if (leaving.signal.aborted) return leave(reasonsToStop.left);
    write("\nThe steps end here. Press Ctrl+C once more to leave without the recording.");
    leaving.abort();
  };
  lines.once("close", () => closing.abort());
  lines.on("SIGINT", interrupts);
  process.on("SIGINT", interrupts);
  process.on("SIGHUP", () => closing.abort());
  process.on("SIGTERM", closes);
  const forgetsWhatWasTyped = async () => {
    await Bun.sleep(settledMillis);
    await new Promise((resolve) => setImmediate(resolve));
    if (lines.terminal && lines.line !== "") lines.write(null, { ctrl: true, name: "u" });
  };
  const terminal: Terminal = {
    isTerminal,
    ask: async (question, signal) => {
      await forgetsWhatWasTyped();
      return lines.question(`${question}\n> `, { signal: AbortSignal.any([signal, closing.signal]) });
    },
    show: (code) => write("qr" in code ? draw(code.qr).split("\n").map(whiteOnBlack).join("\n") : code.text),
    tell: write,
    atEnd: (lines) => void last.push(lines),
    leaving: leaving.signal,
  };
  const end = await Effect.runPromiseExit(run(terminal), { signal: closing.signal }).catch(() => undefined);
  if (end !== undefined && Exit.isSuccess(end)) {
    tellTheLast();
    return process.exit(0);
  }
  const error = end === undefined ? undefined : Option.getOrUndefined(Exit.findErrorOption(end));
  return leave(closing.signal.aborted ? reasonsToStop.terminal_closed : isStopped(error) ? reasonsToStop[error.why] : "The program failed.");
};
