import type { Registration } from "@ownmcp.dev/contracts/grant";
import { Clock, Duration, Effect, Exit, Layer, Logger, Scope } from "effect";
import { type AccessEnd, type Issuer, makeIssuer, type OnEnd } from "../../src/tailscale-route/issuer/issuer.ts";
import type { Exchange, OwnerBinding, Started } from "../../src/tailscale-route/issuer/rows.ts";
import type { MirrorPlace } from "../../src/daemon.ts";
import { type FixtureOptions, platformAt } from "../platform-engine.ts";
import { issuer as origin, type Name, onEnd, registrations, tokenOf } from "./harness.ts";

const start = "2026-12-27T10:00:00.000Z";

export const binding: OwnerBinding = { device: "secret-device", node: "secret-node", user: "secret-user", login: "secret-login@example.com", issuer: origin, resource: `${origin}/secret-prefix-7f3a/mcp` };

export const nameOf = (name: Name) => `secret-name-${name}`;

export const refreshOf = (name: Name, turn = 0) => `secret-refresh-${name}-${turn}`;

export const accessOf = (name: Name, turn = 0) => (turn === 0 ? tokenOf(name) : `${tokenOf(name)}-${turn}`);

export const secrets = (name: Name, turn = 0) => ({ access: accessOf(name, turn), refresh: refreshOf(name, turn) });

export type Moving = { readonly clock: Clock.Clock; readonly later: (ms: number) => void };

export const moving = (heldMs = Number.POSITIVE_INFINITY): Moving => {
  const real = Clock.Clock.defaultValue();
  let now = Date.parse(start);
  const [millis, nanos] = [() => now, () => BigInt(now) * 1_000_000n];
  const sleeping = new Map<() => void, number>();
  const held = (ms: number) =>
    Effect.callback<void>((resume) => {
      const wake = () => resume(Effect.void);
      sleeping.set(wake, now + ms);
      return Effect.sync(() => void sleeping.delete(wake));
    });
  const sleep = (duration: Duration.Duration) => (Duration.toMillis(duration) < heldMs ? real.sleep(duration) : held(Duration.toMillis(duration)));
  const clock: Clock.Clock = { sleep, currentTimeMillisUnsafe: millis, currentTimeMillis: Effect.sync(millis), currentTimeNanosUnsafe: nanos, currentTimeNanos: Effect.sync(nanos), monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(), monotonicTimeNanos: Effect.sync(() => real.monotonicTimeNanosUnsafe()) };
  const later = (ms: number) => {
    now += ms;
    for (const [wake, until] of [...sleeping])
      if (until <= now) {
        sleeping.delete(wake);
        wake();
      }
  };
  return { clock, later };
};

export const alone = (place: MirrorPlace) => makeIssuer(place, Layer.build(place.journalServices));

export const issuerAt = async (root: string, options: FixtureOptions = {}, time = moving(), built: (place: MirrorPlace) => Effect.Effect<Issuer, never, Scope.Scope> = alone) => {
  const fixture = platformAt(root, options);
  const logs: string[] = [];
  const logger = Logger.layer([Logger.make((entry) => void logs.push(Logger.formatJson.log(entry)))]);
  const scope = Scope.makeUnsafe();
  const stop = () => Effect.runPromise(Scope.close(scope, Exit.void));
  onEnd(stop);
  const environment = Layer.merge(logger, Layer.succeed(Clock.Clock)(time.clock));
  const issuer = await Effect.runPromise(built(fixture.place).pipe(Scope.provide(scope), Effect.provide(environment)));
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.provide(effect, environment));
  const exchange = (name: Name, fields: Partial<Exchange> = {}): Exchange => ({
    ...secrets(name),
    registration: registrations[name],
    generation: 1,
    family: undefined,
    code: `secret-code-${name}`,
    bindings: `bindings-${name}`,
    codeUntil: time.clock.currentTimeMillisUnsafe() + 60_000,
    ...fields,
  });
  const register = (name: Name) => issuer.register({ clientId: registrations[name].clientId, name: nameOf(name), redirects: ["http://127.0.0.1/callback"] });
  const signIn = (name: Name, fields?: Partial<Exchange>) => run(Effect.andThen(register(name), issuer.start(exchange(name, fields))));
  const bind = (owner = binding) => run(issuer.bind(owner));
  const open = async (...names: ReadonlyArray<Name>) => {
    await run(Effect.andThen(issuer.provisioned, issuer.bind(binding)));
    for (const name of names) await signIn(name);
  };
  const rotated = (name: Name, turn = 1, from = turn - 1) => run(issuer.rotate({ registration: registrations[name], refresh: refreshOf(name, from), next: secrets(name, turn) }));
  const passes = async (token: string) => (await run(issuer.verify(token)))._tag === "Some";
  const watch = (listener: OnEnd) => run(Scope.provide(issuer.onEnd(listener), scope));
  const ends = async () => {
    const heard: AccessEnd[] = [];
    await watch((end) => Effect.sync(() => void heard.push(end)));
    return heard;
  };
  const entry = async (registration: Registration) => (await run(issuer.registered)).find((held) => held.registration.clientId === registration.clientId);
  return { ...fixture, ...time, issuer, logs, stop, run, exchange, register, signIn, bind, open, rotated, passes, entry, watch, ends };
};

export const issuedBy = (answer: Started) => {
  if (answer._tag !== "Started") throw new Error(`The exchange answered ${answer._tag}.`);
  return answer;
};
