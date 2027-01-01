import { AccountStore, Setup } from "@ownmcp.dev/actions/clients";
import { actions } from "@ownmcp.dev/actions/registry";
import { RegistryShown } from "@ownmcp.dev/contracts/grant";
import { accountLayouts, legacyLayout, resetProfiles } from "@ownmcp.dev/browser/profile";
import { plainReport, storageReport } from "@ownmcp.dev/mirror/storage-doctor";
import { Clock, Console, DateTime, Duration, Effect, Option, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { dataDirectory, type Endpoint, endpoint } from "./endpoint.ts";
import { engineFence } from "./fence-file.ts";
import { EndpointForeign, EndpointUnavailable, EndpointUnsafe, EngineNotAnswering, ResetPending } from "./errors.ts";
import { callerOver } from "./rpc.ts";
import { oneLine } from "./terminal.ts";
import { dial } from "./transport.ts";
import { guide, repair, type State } from "./repair.ts";
import { build, version } from "./version.ts";

const Release = Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d{0,3})(?:\.(?:0|[1-9]\d{0,3})){2}$/));

const Unobserved = Schema.Literal("unknown");

const common = { format: Schema.Literal("ownmcp-support@1"), doctor_version: Release };

const Support = Schema.Union([
  Schema.Struct({
    ...common,
    engine: Schema.Literal("answering"),
    engine_version: Release,
    managed_registration: Schema.Literals(["valid", "invalid", "unknown"]),
    provider_session: Schema.Literals(["signed_in", "signed_out", "unknown"]),
    store: AccountStore,
    relay_link: Schema.Literals(["connected", "unreachable", "not_configured", "unknown"]),
  }),
  Schema.Struct({
    ...common,
    engine: Schema.Literals(["refused", "not_answering", "unknown"]),
    engine_version: Schema.Null,
    managed_registration: Unobserved,
    provider_session: Unobserved,
    store: Unobserved,
    relay_link: Unobserved,
  }),
]);

export const decodeSupport = Schema.decodeUnknownEffect(Support, { onExcessProperty: "error" });

const encodeSupport = Schema.encodeEffect(Schema.fromJsonString(Support));

export type Observation = { readonly engine: "answering"; readonly release: string; readonly registry?: RegistryShown } | { readonly engine: Exclude<State, "answering">; readonly cause?: string };

const deadline = Duration.seconds(5);

const isRefusal = Schema.is(Schema.Union([EndpointUnsafe, EndpointForeign]));

const Reply = Schema.Struct({ version: Release, registry: Schema.optionalKey(Schema.toType(RegistryShown)) });

const silent: Observation = { engine: "not_answering" };

const statusOf = (target: Endpoint) =>
  Effect.scoped(Effect.flatMap(Effect.acquireRelease(dial(target), (duplex) => Effect.sync(duplex.destroy)), (duplex) => Effect.flatMap(callerOver(duplex, actions), (call) => call("status show", {}))));

const lookupFailed = new EndpointUnavailable({ endpoint: "the engine endpoint", reason: "the lookup failed" });

export const observe = <E extends { readonly _tag: string }, R, F, Q>(resolved: Effect.Effect<Endpoint, E, R>, read: (target: Endpoint) => Effect.Effect<unknown, F, Q>, bound: Duration.Duration = deadline) =>
  Effect.flatMap(Effect.result(Effect.catchDefect(resolved, () => Effect.fail(lookupFailed))), (found): Effect.Effect<Observation, never, Q> => {
    if (found._tag === "Failure") return Effect.succeed({ engine: isRefusal(found.failure) ? "refused" : "unknown", cause: found.failure._tag });
    return Effect.raceFirst(
      Effect.as(Effect.sleep(bound), silent),
      Effect.gen(function* () {
        const end = (yield* Clock.monotonicTimeNanos) + Duration.toNanosUnsafe(bound);
        const observed = yield* read(found.success).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Reply)),
          Effect.map(({ version: release, registry }): Observation => ({ engine: "answering", release, ...(registry === undefined ? {} : { registry }) })),
          Effect.catchIf(isRefusal, (error) => Effect.succeed<Observation>({ engine: "refused", cause: error._tag })),
          Effect.orElseSucceed(() => silent),
        );
        return (yield* Clock.monotonicTimeNanos) >= end ? silent : observed;
      }),
    );
  });

const setupOf = (target: Endpoint) =>
  Effect.scoped(Effect.flatMap(Effect.acquireRelease(dial(target), (duplex) => Effect.sync(duplex.destroy)), (duplex) => Effect.flatMap(callerOver(duplex, actions), (call) => call("client setup", {}))));

const agreed = <A extends string>(words: ReadonlyArray<A>): A | "unknown" => {
  const [word, ...others] = new Set(words);
  return word === undefined || others.length > 0 ? "unknown" : word;
};

const wordsOf = ({ clients, accounts = [], relay }: Setup) => ({
  managed_registration: agreed(
    clients.flatMap(({ registration: { state } }) => {
      if (state === "absent") return [];
      if (state === "valid") return ["valid" as const];
      return [state === "other_installation" || state === "changed" ? ("invalid" as const) : ("unknown" as const)];
    }),
  ),
  provider_session: agreed(accounts.map(({ session }) => session)),
  store: agreed(accounts.map(({ store }) => store)),
  relay_link: relay,
});

const unobserved = { managed_registration: "unknown", provider_session: "unknown", store: "unknown", relay_link: "unknown" } as const;

export const supportOf = (observation: Observation, setup: Option.Option<Setup> = Option.none()) =>
  decodeSupport({
    format: "ownmcp-support@1",
    doctor_version: version,
    engine: observation.engine,
    engine_version: observation.engine === "answering" ? observation.release : null,
    ...Option.match(setup, { onNone: () => unobserved, onSome: wordsOf }),
  });

const plainState = (observation: Observation) => {
  if (observation.engine === "answering") return `answering, ${observation.release}`;
  const state = observation.engine === "not_answering" ? "not answering" : observation.engine;
  return observation.cause === undefined ? state : `${state}, ${observation.cause}`;
};

const labelLength = 80;

const registryLines = ({ checkedAt, failure, integrations }: RegistryShown) => [
  ...integrations.map(({ label, version, needsNewerApp }) => `integration: ${oneLine(label, labelLength)}, ${version ?? "off"}${needsNewerApp ? ", a newer version needs an update of OwnMCP" : ""}`),
  `integrations checked: ${checkedAt === undefined ? "never" : DateTime.formatIso(checkedAt)}${failure === undefined ? "" : `, the last check failed: ${failure}`}`,
];

const restLines = ({ deletedTextLeft: accounts }: Setup) =>
  accounts === undefined
    ? []
    : [`deleted messages: some of their text is still in the search index of ${accounts === 1 ? "one account" : `${accounts} accounts`}, and searches do not show it. OwnMCP tries again by itself to remove it, you have nothing to do.`];

const plain = (observation: Observation, setup: Option.Option<Setup>) =>
  Effect.gen(function* () {
    yield* Console.log(`version: ${version}`);
    yield* Console.log(`engine: ${plainState(observation)}`);
    if (observation.engine === "answering" && observation.registry !== undefined) for (const line of registryLines(observation.registry)) yield* Console.log(line);
    if (Option.isSome(setup)) for (const line of restLines(setup.value)) yield* Console.log(line);
    yield* Console.log(`next: ${repair[observation.engine]}`);
    if (observation.engine !== "answering") yield* Console.error("Run ownmcp-engine doctor --help for the first repair of each state.");
  });

const json = (observation: Observation, setup: Option.Option<Setup>) => Effect.flatMap(Effect.flatMap(supportOf(observation, setup), encodeSupport), (line) => Console.log(line));

const setupRead = Effect.flatMap(Effect.flatMap(endpoint, setupOf), Schema.decodeUnknownEffect(Setup));

export const setupUntil = <E, R>(end: bigint, read: Effect.Effect<Setup, E, R>) =>
  Effect.gen(function* () {
    const left = end - (yield* Clock.monotonicTimeNanos);
    if (left <= 0n) return Option.none<Setup>();
    return yield* Effect.catchCause(Effect.timeoutOption(read, Duration.nanos(left)), () => Effect.succeed(Option.none<Setup>()));
  });

const help = [`ownmcp-engine ${version} reports whether the engine of the OwnMCP desktop app answers on this device, and the first repair.`, `Build ${build.id} for ${build.target}.`, ...guide(build.target, version)].join("\n  ");

const storage = (asJson: boolean) =>
  Effect.gen(function* () {
    const data = yield* dataDirectory;
    const report = yield* storageReport(data, yield* accountLayouts(data));
    yield* asJson ? Console.log(JSON.stringify(report)) : Effect.forEach(plainReport(report), (line) => Console.log(line), { discard: true });
  });

const browserProfile = Effect.scoped(Effect.gen(function* () {
  const data = yield* dataDirectory;
  const layouts = [...(yield* accountLayouts(data)), legacyLayout(data)];
  for (const layout of layouts) yield* Console.log(`profile: ${layout.profile}`);
  const fence = yield* engineFence(data);
  if (fence._tag !== "Taken") {
    yield* Console.log("pending: the engine is running or stopping. Quit OwnMCP, then run the reset again.");
    return yield* new ResetPending();
  }
  const reset = yield* resetProfiles(layouts).pipe(
    Effect.catch((failure) =>
      failure.profile === undefined
        ? Effect.die(failure)
        : Effect.andThen(
            Console.log(`incomplete: the profile ${failure.profile} is not fully deleted (${failure.detail}). Some sign-ins may already be deleted. Close every program that uses the profile and check that you are allowed to delete it, then run the reset again.`),
            Effect.fail(new ResetPending()),
          ),
    ),
  );
  if (reset._tag === "Pending") {
    yield* Console.log(`pending: a process still holds the profile ${reset.profile}. Quit OwnMCP and every Chrome on it, then run the reset again.`);
    return yield* new ResetPending();
  }
  yield* Console.log("cleared: every sign-in held in the listed profiles");
}));

export const doctor = Command.make(
  "doctor",
  {
    json: Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Prints the report as one line of JSON: the ownmcp-support@1 document, or with --storage the storage report with the size per account and one record per file.")),
    reset: Flag.Literals("reset", ["browser-profile"]).pipe(
      Flag.optional,
      Flag.withDescription("browser-profile deletes the Chrome profiles that OwnMCP starts, one per account and the legacy profile, with every sign-in held there, once the engine and every Chrome on them have stopped."),
    ),
    storage: Flag.Boolean("storage").pipe(Flag.withDefault(false), Flag.withDescription("Reads the storage of this installation from disk, with the stores closed, and leaves every file unchanged.")),
  },
  (flags) =>
  Effect.gen(function* () {
    if (Option.isSome(flags.reset)) return yield* browserProfile;
    if (flags.storage) return yield* storage(flags.json);
    const end = (yield* Clock.monotonicTimeNanos) + Duration.toNanosUnsafe(deadline);
    const observation = yield* observe(endpoint, statusOf);
    const setup = observation.engine === "answering" ? yield* setupUntil(end, setupRead) : Option.none();
    const report = flags.json ? json(observation, setup) : plain(observation, setup);
    yield* Effect.orDie(report);
    if (observation.engine !== "answering") return yield* new EngineNotAnswering();
  }),
).pipe(Command.withDescription(help));
