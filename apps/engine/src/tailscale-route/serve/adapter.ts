import type { RouteState } from "@ownmcp.dev/contracts/tailscale";
import { Data, Effect, Fiber, Option, Schema, type Scope, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { ServeHost } from "./host.ts";
import { ServeDocument, StatusDocument } from "./status.ts";

export class TailscaleFailed extends Data.TaggedError("TailscaleFailed")<{ readonly state: Extract<RouteState, "not_installed" | "connection_unavailable"> }> {}

export type SessionEnd = Extract<RouteState, "port_taken" | "no_permission" | "connection_unavailable">;

export type Tailscale = {
  readonly status: Effect.Effect<StatusDocument, TailscaleFailed>;
  readonly mappings: Effect.Effect<ServeDocument, TailscaleFailed>;
  readonly serve: (target: string) => Effect.Effect<{ readonly ended: Effect.Effect<SessionEnd> }, TailscaleFailed, Scope.Scope>;
};

const maxAnswer = 4_194_304;

const maxWords = 8_192;

const unavailable = new TailscaleFailed({ state: "connection_unavailable" });

const textOf = <E>(bytes: Stream.Stream<Uint8Array, E>, limit: number) => Stream.runFold(Stream.decodeText(bytes), () => "", (held, text) => (held.length >= limit ? held : held + text));

const endOf = (words: string): SessionEnd => {
  if (/listener already exists for port/i.test(words)) return "port_taken";
  return /access denied|--operator=/i.test(words) ? "no_permission" : "connection_unavailable";
};

export const makeTailscale = ({ command, timing }: ServeHost) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const started = (args: ReadonlyArray<string>, output: "stdout" | "stderr") =>
      Effect.gen(function* () {
        const found = yield* command;
        if (Option.isNone(found)) return yield* new TailscaleFailed({ state: "not_installed" });
        const [program, ...before] = found.value;
        const options = { detached: false, stdin: "ignore", stdout: "ignore", stderr: "ignore", [output]: "pipe", killSignal: "SIGKILL" } as const;
        return yield* Effect.mapError(spawner.spawn(ChildProcess.make(program, [...before, ...args], options)), () => unavailable);
      });

    const answered = <A, I>(schema: Schema.Codec<A, I>, ...args: ReadonlyArray<string>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const child = yield* started(args, "stdout");
          const text = yield* textOf(child.stdout, maxAnswer);
          if ((yield* child.exitCode) !== 0) return yield* unavailable;
          return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text);
        }),
      ).pipe(
        Effect.mapError((error) => (error instanceof TailscaleFailed ? error : unavailable)),
        Effect.timeoutOrElse({ duration: timing.answerWithin, orElse: () => Effect.fail(unavailable) }),
      );

    return {
      status: answered(StatusDocument, "status", "--json", "--peers=false"),
      mappings: answered(ServeDocument, "serve", "status", "--json"),
      serve: (target) =>
        Effect.gen(function* () {
          const child = yield* started(["serve", "--https=443", target], "stderr");
          const words = yield* Effect.forkScoped(Effect.orElseSucceed(textOf(child.stderr, maxWords), () => ""));
          return { ended: Effect.andThen(Effect.exit(child.exitCode), Effect.map(Fiber.join(words), endOf)) };
        }),
    } satisfies Tailscale;
  });
