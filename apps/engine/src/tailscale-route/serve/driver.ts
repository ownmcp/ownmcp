import { classOf } from "@ownmcp.dev/core/log";
import type { RoutePhase, RouteState } from "@ownmcp.dev/contracts/tailscale";
import { mcpPath } from "@ownmcp.dev/front/server";
import { Cause, Duration, Effect, Exit, Option, Result, Scope } from "effect";
import { SecureRandom } from "effect/crypto";
import type { OpenRoute, RouteDriver } from "../../daemon.ts";
import { Stopping } from "../../profiles.ts";
import { originOf } from "../checks.ts";
import { bindingOf, type Owner } from "../issuer/binding.ts";
import { IssuerStore } from "../issuer/issuer.ts";
import type { Listener } from "../listener.ts";
import { atOnce } from "../registries.ts";
import type { SessionEnd } from "./adapter.ts";
import { type Confirmed, confirmedIn, isOwn, isPublic, isSameDevice, isSameOwner, isTaken, leadsTo } from "./status.ts";
import { type Driven, RouteDriven, type Wanted } from "./switch.ts";

type Failure = { readonly state: RouteState; readonly phase: RoutePhase };

type Next = "now" | "switch" | "owner" | "again";

type Mapped = { readonly confirmed: Confirmed; readonly target: string; readonly port: number };

const soonReads = 6;

const lookedAtTwice: ReadonlySet<RouteState> = new Set(["connection_unavailable", "sign_ins_unavailable"]);

const nextAfter = (state: RouteState): Next => {
  switch (state) {
    case "no_permission":
      return "switch";
    case "unreachable":
    case "connection_unavailable":
      return "again";
    default:
      return "owner";
  }
};

const hexadecimal = Effect.flatMap(SecureRandom.SecureRandom, (random) => Effect.map(random.randomBytes(16), (bytes) => Buffer.from(bytes).toString("hex"))).pipe(Effect.provide(SecureRandom.layerWebCrypto));

const refusingOn = (port: number) =>
  Effect.acquireRelease(
    Effect.try(() => Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response(null, { status: 503 }) })),
    (server) => Effect.promise(() => server.stop(true)),
  );

const driving = ({ instanceAt, isMeasured, tailscale, timing, saved, resting, wanted, after, begin, refusedBy, reach }: Driven, open: OpenRoute) =>
  Effect.gen(function* () {
    const issuer = yield* IssuerStore;

    const ownerWait = (reads: number) => Effect.sleep(reads < soonReads ? timing.ownerSoon : timing.ownerLater);

    const settled = saved.noted("withdrawal", "withdrawn", { mappedPort: null });

    const signInsEnded = Effect.gen(function* () {
      if (!saved.current().endsSignIns) return true;
      const ended = yield* Effect.exit(Effect.andThen(Effect.flatMap(issuer.registered, (held) => Effect.forEach(held, ({ registration }) => issuer.close(registration), { discard: true })), saved.change({ endsSignIns: false })));
      return Exit.isSuccess(ended);
    });

    const untilGone = (port: number, from: number, meanwhile: Effect.Effect<void> = Effect.void) =>
      Effect.gen(function* () {
        let turn = from;
        for (let reads = 0; ; reads++) {
          yield* Effect.raceFirst(ownerWait(reads), after(turn));
          ({ turn } = yield* wanted);
          yield* meanwhile;
          const read = yield* Effect.option(tailscale.mappings);
          if (Option.isSome(read) && !leadsTo(read.value, port)) return yield* settled;
          yield* reach("withdrawal_unverified", turn);
        }
      });

    const keptFrom = (port: number, { turn }: Wanted) =>
      Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Effect.scope;
          let isHeld = false;
          const hold = Effect.gen(function* () {
            if (isHeld) return;
            isHeld = Exit.isSuccess(yield* Effect.exit(Scope.provide(refusingOn(port), scope)));
            if (isHeld) return;
            yield* saved.noted("withdrawal", "withdrawal_unverified", { endsSignIns: true });
            yield* signInsEnded;
          });
          yield* hold;
          yield* saved.noted("withdrawal", "withdrawal_unverified");
          yield* reach("withdrawal_unverified", turn);
          yield* untilGone(port, turn, hold);
        }),
      );

    const recovered = (now: Wanted) =>
      Effect.gen(function* () {
        const { mappedPort } = saved.current();
        if (mappedPort === null) return undefined;
        const read = isMeasured ? yield* Effect.option(tailscale.mappings) : Option.none();
        if (Option.isNone(read)) {
          yield* reach("withdrawal_unverified", now.turn);
          return now.on && isMeasured ? "owner" : "switch";
        }
        if (leadsTo(read.value, mappedPort)) {
          yield* keptFrom(mappedPort, now);
          return "now";
        }
        yield* settled;
        return undefined;
      });

    const confirmed = Effect.gen(function* () {
      const read = yield* Effect.result(tailscale.status);
      const found = Result.isSuccess(read) ? confirmedIn(read.success) : read.failure.state;
      return typeof found === "string" ? { state: found, phase: "status" as const } : found;
    });

    const mappingsOf = Effect.mapError(tailscale.mappings, ({ state }): Failure => ({ state, phase: "mapping" }));

    const signInsAt = (owner: Owner): Effect.Effect<Failure | undefined> =>
      Effect.map(Effect.exit(issuer.checked(bindingOf(owner))), (checked) => (Exit.isSuccess(checked) ? undefined : { state: "sign_ins_unavailable", phase: "sign_ins" }));

    const free: Effect.Effect<Confirmed | Failure> = Effect.gen(function* () {
      const found = yield* confirmed;
      if ("state" in found) return found;
      const read = yield* Effect.result(mappingsOf);
      if (Result.isFailure(read)) return read.failure;
      if (isPublic(read.success, found.host)) return { state: "funnel_on", phase: "mapping" };
      if (isTaken(read.success)) return { state: "port_taken", phase: "mapping" };
      return (yield* signInsAt(found.owner)) ?? found;
    });

    const departure = ({ confirmed: { owner, host }, target }: Mapped): Effect.Effect<Failure | "changed" | undefined> =>
      Effect.gen(function* () {
        const [now, read, signIns] = yield* Effect.all([confirmed, Effect.result(mappingsOf), signInsAt(owner)], { concurrency: "unbounded" });
        if ("state" in now) return now;
        if (!isSameOwner(now.owner, owner)) return "changed";
        if (Result.isFailure(read)) return read.failure;
        if (isPublic(read.success, host)) return { state: "funnel_on", phase: "mapping" };
        if (isOwn(read.success, host, target)) return signIns;
        return { state: isTaken(read.success) ? "port_taken" : "connection_unavailable", phase: "mapping" };
      });

    const watched = (mapped: Mapped) =>
      Effect.flatMap(departure(mapped), (first) => (typeof first === "object" && lookedAtTwice.has(first.state) ? departure(mapped) : Effect.succeed(first)));

    const appears = ({ confirmed: { host }, target }: Mapped) =>
      Effect.gen(function* () {
        for (let pause = 50; ; pause = Math.min(pause * 2, 1_000)) {
          const read = yield* Effect.option(tailscale.mappings);
          if (Option.isSome(read) && isPublic(read.value, host)) return { state: "funnel_on", phase: "mapping" } satisfies Failure;
          if (Option.isSome(read) && isOwn(read.value, host, target)) return undefined;
          yield* Effect.sleep(pause);
        }
      });

    const answers = (host: string, instance: string) =>
      Effect.gen(function* () {
        for (;;) {
          const answer = yield* Effect.timeoutOption(instanceAt(host), timing.instanceAnswerWithin);
          if (Option.contains(Option.flatten(answer), instance)) return undefined;
          yield* Effect.sleep(timing.instanceEvery);
        }
      }).pipe(Effect.timeoutOrElse({ duration: timing.instanceWithin, orElse: () => Effect.succeed<Failure>({ state: "unreachable", phase: "instance" }) }));

    const kept = (mapped: Mapped, instance: string, listener: Listener, { turn }: Wanted, isMapped: boolean, served: () => void) =>
      Effect.gen(function* () {
        const { host } = mapped.confirmed;
        const missing = isMapped ? undefined : yield* Effect.timeoutOrElse(appears(mapped), { duration: timing.mappedWithin, orElse: () => Effect.succeed<Failure>({ state: "connection_unavailable", phase: "mapping" }) });
        const failure = missing ?? (yield* answers(host, instance)) ?? (yield* watched(mapped));
        if (failure !== undefined) return failure;
        yield* listener.admit;
        yield* saved.noted("ready", "ready");
        yield* reach("ready", turn, `${originOf({ host })}${mcpPath}`);
        served();
        for (;;) {
          yield* Effect.sleep(timing.watchEvery);
          const left = yield* watched(mapped);
          if (left !== undefined) return left;
        }
      });

    const isWithdrawn = ({ confirmed: { owner }, port }: Mapped) =>
      Effect.gen(function* () {
        const [now, read, { on }] = yield* Effect.all([confirmed, Effect.option(tailscale.mappings), wanted], { concurrency: "unbounded" });
        return Option.isSome(read) && !leadsTo(read.value, port) && (on || ("owner" in now && isSameDevice(now.owner, owner)));
      });

    const withdrawn = (mapped: Mapped) =>
      Effect.gen(function* () {
        for (let pause = 50; !(yield* isWithdrawn(mapped)); pause = Math.min(pause * 2, 1_000)) yield* Effect.sleep(pause);
      }).pipe(Effect.timeoutOption(timing.withdrawnWithin), Effect.map(Option.isSome));

    const attempted = (now: Wanted, served: () => void): Effect.Effect<Next, never, IssuerStore> =>
      Effect.scoped(
        Effect.gen(function* () {
          const { turn } = now;
          const failed = ({ state, phase }: Failure, turn: number) => Effect.as(Effect.andThen(saved.noted(phase, state), reach(state, turn)), nextAfter(state));
          yield* begin;
          const found = yield* Effect.raceFirst(free, Effect.as(after(turn), undefined));
          if (found === undefined) return "now";
          if ("state" in found) return yield* failed(found, turn);
          const { host, owner } = found;

          const [prefix, instance] = [yield* hexadecimal, yield* hexadecimal];
          const opened = yield* Effect.exit(open({ place: { host, prefix }, owner, instance }));
          if (Exit.isFailure(opened)) {
            if (Cause.hasInterruptsOnly(opened.cause)) return yield* Effect.interrupt;
            yield* Effect.logError(`The private network route opened no port: ${classOf(Cause.squash(opened.cause))}`);
            return yield* failed({ state: "connection_unavailable", phase: "mapping" }, turn);
          }
          const listener = opened.value;
          yield* refusedBy(listener.refuse);
          if ((yield* wanted).turn !== turn) return "now";
          const mapped: Mapped = { confirmed: found, target: `http://127.0.0.1:${listener.port}/${prefix}`, port: listener.port };
          const child = yield* Scope.fork(yield* Effect.scope);

          const lastRead = Effect.andThen(
            Scope.close(child, Exit.void),
            Effect.flatMap(Effect.timeoutOption(Effect.interruptible(isWithdrawn(mapped)), timing.lastReadWithin), (gone) => (Option.contains(gone, true) ? settled : Effect.void)),
          );

          const held = Effect.gen(function* () {
            yield* saved.noted("mapping", "starting", { mappedPort: listener.port });
            yield* reach("starting", turn);
            const session = yield* Effect.result(Scope.provide(tailscale.serve(mapped.target), child));
            const lost: Effect.Effect<Failure> = Result.isFailure(session) ? Effect.succeed({ state: session.failure.state, phase: "mapping" }) : Effect.map(session.success.ended, (state: SessionEnd) => ({ state, phase: "mapping" }));
            const first = yield* Effect.timeoutOption(Effect.raceFirst(lost, appears(mapped)), timing.heldFor);
            const failure = Option.isSome(first) ? first.value : undefined;
            const ended = failure ?? (yield* Effect.raceAllFirst([lost, Effect.as(after(turn), "changed" as const), kept(mapped, instance, listener, now, Option.isSome(first), served)]));
            yield* listener.refuse;
            yield* Scope.close(child, Exit.void);
            const isGone = yield* withdrawn(mapped);
            const latest = yield* wanted;
            if (!isGone) {
              yield* saved.noted("withdrawal", "withdrawal_unverified");
              yield* reach("withdrawal_unverified", latest.turn);
              yield* listener.close(atOnce);
              yield* untilGone(mapped.port, latest.turn);
              return "now";
            }
            yield* settled;
            if (ended === "changed" || latest.turn !== turn) return "now";
            return yield* failed(ended, turn);
          });
          return yield* Effect.onInterrupt(held, () => lastRead);
        }),
      );

    let tries = 0;
    let reads = 0;
    let last = 0;
    for (;;) {
      const now = yield* wanted;
      if (now.turn !== last) [tries, reads, last] = [0, 0, now.turn];
      const next: Next = yield* Effect.gen(function* () {
        const waits = yield* recovered(now);
        if (waits !== undefined) return waits;
        if (!(yield* signInsEnded)) {
          yield* reach("sign_ins_pending", now.turn);
          return "owner";
        }
        if (now.on && resting === "off") return yield* attempted(now, () => void ([tries, reads] = [0, 0]));
        yield* reach(resting, now.turn);
        return "switch";
      });
      if (next === "now") continue;
      const pause = next === "switch" ? Effect.never : next === "owner" ? ownerWait(reads++) : Effect.sleep(Duration.min(Duration.times(Duration.fromInputUnsafe(timing.againAfter), 2 ** Math.min(tries++, 16)), Duration.fromInputUnsafe(timing.againMost)));
      yield* Effect.raceFirst(pause, after(now.turn));
    }
  });

export const serveDriver: RouteDriver<IssuerStore | RouteDriven> = (open) =>
  Effect.gen(function* () {
    const driven = yield* RouteDriven;
    yield* Effect.addFinalizer(() => driven.saved.savedAgain);
    yield* Effect.forkScoped(Effect.andThen(yield* Stopping, driven.leave));
    return yield* driving(driven, open);
  });
