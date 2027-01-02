import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { nextStepsOn, reachOn, type RouteShown, type RouteState, stepCommands } from "@ownmcp.dev/contracts/tailscale";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Context, Deferred, Effect, Fiber, Layer, type Scope, Semaphore, Stream, SubscriptionRef } from "effect";
import { ShellControl } from "../../supervised.ts";
import { system } from "../../system.ts";
import { makeTailscale, type Tailscale } from "./adapter.ts";
import { ServeHost } from "./host.ts";
import { savedIn } from "./saved.ts";

export type Wanted = { readonly on: boolean; readonly turn: number };

type Reached = { readonly state: RouteState; readonly turn: number; readonly address?: string };

export type Driven = Pick<ServeHost, "instanceAt" | "timing" | "isMeasured"> & {
  readonly tailscale: Tailscale;
  readonly saved: Effect.Success<ReturnType<typeof savedIn>>;
  readonly resting: Extract<RouteState, "off" | "unmeasured" | "needs_app">;
  readonly wanted: Effect.Effect<Wanted>;
  readonly after: (turn: number) => Effect.Effect<void>;
  readonly begin: Effect.Effect<void>;
  readonly refusedBy: (refuse: Effect.Effect<void>) => Effect.Effect<void, never, Scope.Scope>;
  readonly reach: (state: RouteState, turn: number, address?: string) => Effect.Effect<void>;
  readonly leave: Effect.Effect<void>;
};

export class RouteDriven extends Context.Service<RouteDriven, Driven>()("ownmcp/engine/RouteDriven") {}

export type RouteSwitch = {
  readonly shown: Effect.Effect<RouteShown>;
  readonly turn: (on: boolean) => Effect.Effect<RouteShown, CatalogError>;
};

const nextSteps = nextStepsOn(system);

const warning = reachOn(system);

const refusal = (state: "unmeasured" | "needs_app"): CatalogError => ({
  _tag: "InputInvalid",
  details: [{ origin: "core", text: `The private network address stays off, and nothing was changed. ${nextSteps[state]}` }],
  paths: ["/on"],
});

export const RouteSwitch = Context.Reference<RouteSwitch>("ownmcp/engine/RouteSwitch", {
  defaultValue: () => ({ shown: Effect.succeed({ on: false, state: "needs_app", captive: "unchecked" }), turn: () => Effect.fail(refusal("needs_app")) }),
});

const running: ReadonlySet<RouteState> = new Set(["starting", "ready"]);

export const makeRouteSwitch = (file: string) =>
  Effect.gen(function* () {
    const host = yield* ServeHost;
    const { present } = yield* ShellControl;
    const saved = yield* savedIn(file);
    const resting = host.isMeasured ? (host.needsApp && !present ? "needs_app" : "off") : "unmeasured";
    const { on, mappedPort } = saved.current();
    const wanted = yield* SubscriptionRef.make<Wanted>({ on, turn: 1 });
    const reached = yield* SubscriptionRef.make<Reached>({ state: mappedPort === null ? resting : "withdrawal_unverified", turn: 0 });
    const left = yield* Deferred.make<void>();
    const turning = Semaphore.makeUnsafe(1);
    let refused: Effect.Effect<void> = Effect.void;

    const stateOf = ({ on, turn }: Wanted, { state, turn: at }: Reached): RouteState => {
      if (running.has(state) && at < turn) return on ? "starting" : "stopping";
      return !on && state === resting && saved.isUnsaved() ? "off_unsaved" : state;
    };

    const shown = Effect.sync((): RouteShown => {
      const [now, at] = [SubscriptionRef.getUnsafe(wanted), SubscriptionRef.getUnsafe(reached)];
      const { observation } = saved.current();
      const state = stateOf(now, at);
      const [next, command] = [nextSteps[state], stepCommands[state]];
      return { on: now.on, ...(now.on ? { warning } : {}), state, ...(next === null ? {} : { next }), ...(command === undefined ? {} : { command }), ...(at.address === undefined || state !== "ready" ? {} : { address: at.address }), ...(observation === undefined ? {} : { observation }), captive: observation === undefined ? "unchecked" : "unknown" };
    });

    const savedLater = Effect.gen(function* () {
      while (saved.isUnsaved()) {
        yield* Effect.sleep(host.timing.saveEvery);
        yield* Effect.flatMap(Effect.forkDetach(saved.savedAgain), Fiber.await);
      }
    });
    yield* Effect.forkScoped(Stream.runDrain(Stream.switchMap(SubscriptionRef.changes(wanted), () => Stream.fromEffect(savedLater))));

    const turned = (on: boolean) =>
      turning.withPermit(
        Effect.gen(function* () {
          const [before, { state }] = [yield* SubscriptionRef.get(wanted), yield* SubscriptionRef.get(reached)];
          if (on && before.on && running.has(state)) return 0;
          if (on) yield* Effect.mapError(saved.change({ on }), (): CatalogError => ({ _tag: "NotSaved" }));
          else yield* Effect.andThen(saved.off, Effect.suspend(() => refused));
          const next = { on, turn: before.turn + 1 };
          yield* SubscriptionRef.set(wanted, next);
          return next.turn;
        }),
      );

    const reaches = (turn: number) => SubscriptionRef.changes(reached).pipe(Stream.filter((now) => now.turn >= turn), Stream.take(1), Stream.runDrain);

    const driven: Driven = {
      instanceAt: host.instanceAt,
      timing: host.timing,
      isMeasured: host.isMeasured,
      tailscale: yield* makeTailscale(host),
      saved,
      resting,
      wanted: SubscriptionRef.get(wanted),
      after: (turn) => SubscriptionRef.changes(wanted).pipe(Stream.filter((now) => now.turn > turn), Stream.take(1), Stream.runDrain),
      begin: SubscriptionRef.update(reached, (now): Reached => (now.state === resting ? { ...now, state: "starting" } : now)),
      refusedBy: (refuse) => Effect.acquireRelease(Effect.sync(() => void (refused = refuse)), () => Effect.sync(() => void (refused = Effect.void))),
      reach: (state, turn, address) =>
        Effect.gen(function* () {
          const before = yield* SubscriptionRef.get(reached);
          if (before.state !== state) yield* Effect.logInfo(`The private network route: ${state}`);
          yield* SubscriptionRef.set(reached, { state, turn, ...(address === undefined ? {} : { address }) });
        }),
      leave: Effect.asVoid(Deferred.succeed(left, undefined)),
    };

    const held: RouteSwitch = {
      shown,
      turn: (on) =>
        Effect.gen(function* () {
          if (on && resting !== "off") return yield* Effect.fail(refusal(resting));
          yield* Effect.flatMap(turned(on), (turn) => Effect.interruptible(Effect.raceFirst(reaches(turn), Deferred.await(left))));
          return yield* shown;
        }),
    };
    return Context.make(RouteDriven, driven).pipe(Context.add(RouteSwitch, held));
  });

export const layerRouteSwitch = (file: string) => Layer.effectContext(makeRouteSwitch(file)).pipe(Layer.provide(BunServices.layer));
