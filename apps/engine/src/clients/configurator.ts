import { alias, type Connected, type FileOperation, type Launch, launchOf, type LocalClient, localClients, type ManagedReason, type ObservedKind, type Registration, type Step, type System, type Undone } from "@ownmcp/actions/clients";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { defaultProfile, ProfileId } from "@ownmcp/contracts/profile";
import { Context, Duration, Effect, Option, Schema } from "effect";
import { argumentAfter, argumentsText, commandOf, decodeDocument, entryText, fingerprintOf } from "./document.ts";
import { asideOf, generationAt, identityOf, inodeOf, isRefusal, moveAside, type Contents, type Observed, observe, publishVacant, removeFile, sharedContents, stage, stageOf } from "./files.ts";
import type { Journal, Operation, Planned, Receipt, Target } from "./journal.ts";
import { destinationOf, type Surroundings } from "./places.ts";

export type Point = "connect:intent" | "connect:staged" | "connect:recorded" | "connect:linked" | "connect:observed" | "recover:unstaged" | "undo:intent" | "undo:moved" | "undo:removed" | "undo:verified";

export type Settings = {
  readonly journal: Journal;
  readonly system: System;
  readonly surroundings: Surroundings;
  readonly osUser: string;
  readonly installation: string;
  readonly command: string | undefined;
  readonly qualifies: (client: LocalClient, operation: FileOperation, destination: string) => Effect.Effect<boolean>;
  readonly reached?: (point: Point) => Effect.Effect<void>;
  readonly contents?: (file: string) => Promise<Contents>;
};

export type Configurator = {
  readonly profileIn: (client: LocalClient) => Effect.Effect<string | undefined>;
  readonly registration: (client: LocalClient, admits: (profile: string) => Effect.Effect<boolean>) => Effect.Effect<Registration>;
  readonly connect: (request: { readonly client: LocalClient; readonly profile: string; readonly ready?: Effect.Effect<void, CatalogError> }) => Effect.Effect<Connected, CatalogError>;
  readonly undo: (request: { readonly client: LocalClient }) => Effect.Effect<Undone, CatalogError>;
  readonly reconcile: Effect.Effect<void>;
};

export const ClientConfigurator = Context.Reference<Option.Option<Configurator>>("ownmcp/engine/ClientConfigurator", { defaultValue: () => Option.none() });

type Entry = { readonly [name: string]: Schema.Json };

type Intended = { readonly launch: Launch; readonly entry: Entry; readonly fingerprint: string };

type Seen = { readonly _tag: "Absent"; readonly directory: boolean } | { readonly _tag: "File"; readonly fingerprint: string | undefined; readonly outdated: boolean; readonly generation: string };

const registrationWithin = Duration.seconds(1);

export const unknownRegistration: Registration = { state: "unknown" };

const sameDestination = (system: System, client: LocalClient) => (other: LocalClient) =>
  other.format.format === client.format.format && JSON.stringify(other.systems[system].destination) === JSON.stringify(client.systems[system].destination);

export const readersOf = (system: System, client: LocalClient) => localClients.filter(sameDestination(system, client)).map(({ id }) => id);

const isProfile = Schema.is(ProfileId);

const observedOf = (outcome: string | undefined): ObservedKind => (outcome === "own_fingerprint" || outcome === "foreign_entry" ? outcome : "absent");

const kindOf = (seen: Seen, fingerprint: string): ObservedKind => (seen._tag === "Absent" || seen.fingerprint === undefined ? "absent" : seen.fingerprint === fingerprint ? "own_fingerprint" : "foreign_entry");

const managed = (destination: string, reason: ManagedReason, step: Step) => ({ state: "client_managed" as const, destination, reason, step });

export const makeConfigurator = (settings: Settings): Configurator => {
  const { journal, system, osUser, installation } = settings;
  const command = settings.command ?? "";
  const reached = settings.reached ?? (() => Effect.void);
  const encoder = new TextEncoder();

  const isOutdated = (entry: Schema.Json | undefined) => settings.command !== undefined && commandOf(entry) === settings.command && argumentAfter(entry, "--installation") !== installation;

  const seenOf = (client: LocalClient, observed: Observed): Effect.Effect<Seen, CatalogError> => {
    if (observed._tag === "Absent") return Effect.succeed(observed);
    if (observed._tag === "Unreadable") return Effect.fail({ _tag: "ConfigUnreadable" });
    const decoded = decodeDocument(client.format, new TextDecoder().decode(observed.bytes));
    if (decoded._tag === "Invalid") return Effect.fail({ _tag: "InvalidConfig", reason: decoded.reason });
    return Effect.succeed({ _tag: "File", fingerprint: decoded.entry === undefined ? undefined : fingerprintOf(decoded.entry), outdated: isOutdated(decoded.entry), generation: observed.generation });
  };

  const look = (client: LocalClient, file: string) => Effect.flatMap(observe(file), (observed) => seenOf(client, observed));

  const lookOrForeign = (client: LocalClient, file: string, fingerprint: string) =>
    Effect.map(Effect.exit(look(client, file)), (seen) => (seen._tag === "Success" ? { seen: seen.value, kind: kindOf(seen.value, fingerprint) } : { seen: undefined, kind: "foreign_entry" as const }));

  const addStep = (client: LocalClient, { launch, entry }: Intended): Step => ({
    kind: "add",
    key: client.format.key.join("."),
    entry: entryText(client.format, entry),
    ...(client.commands === undefined ? {} : { command: client.commands.add.stdio(launch) }),
    after: client.after,
  });

  const argumentsStep = (client: LocalClient, { launch }: Intended): Step => ({ kind: "add", key: [...client.format.key, "args"].join("."), entry: argumentsText(client.format, launch.args), after: client.after });

  const removeStep = (client: LocalClient): Step => ({ kind: "remove", key: client.format.key.join("."), ...(client.commands === undefined ? {} : { command: client.commands.remove }), after: client.after });

  const intended = (client: LocalClient, profile: string): Effect.Effect<Intended, CatalogError> => {
    if (settings.command === undefined) return Effect.fail({ _tag: "InstalledCommandMissing" });
    const launch = launchOf(settings.command, profile, installation);
    const entry = client.entries.stdio(launch);
    return Effect.succeed({ launch, entry, fingerprint: fingerprintOf(entry) });
  };

  const targetOf = (client: LocalClient, latest: Receipt | undefined): Effect.Effect<Target, CatalogError> => {
    const destination = latest !== undefined && latest.state !== "removed" ? latest.path : destinationOf(client, system, settings.surroundings);
    return destination === undefined ? Effect.fail({ _tag: "ConfigUnreadable" }) : Effect.succeed({ osUser, scope: "personal", path: destination, alias });
  };

  const settle = <A>(id: string, outcome: string, result: Effect.Effect<A, CatalogError>) => Effect.andThen(journal.finish(id, { phase: "settled", outcome }), result);

  const observedBy = <A>(id: string, work: Effect.Effect<A, CatalogError>) => Effect.tapError(work, (error) => journal.finish(id, { phase: "settled", outcome: error._tag }));

  const unresolvedOf = (operation: Operation, step: Step) => ({ state: "unresolved" as const, operation: operation.id, destination: operation.path, observed: observedOf(operation.outcome), step });

  const occupied = (client: LocalClient, destination: string, id: string, seen: Seen, wanted: Intended): Effect.Effect<Connected, CatalogError> =>
    seen._tag === "File" && seen.outdated
      ? settle(id, "replacement", Effect.succeed(managed(destination, "replacement", argumentsStep(client, wanted))))
      : settle(id, "name_in_use", Effect.fail<CatalogError>({ _tag: "NameInUse" }));

  const publish = (client: LocalClient, planned: Planned, id: string, wanted: Intended, ready: Effect.Effect<void, CatalogError>): Effect.Effect<Connected, CatalogError> =>
    Effect.gen(function* () {
      const bytes = encoder.encode(entryText(client.format, wanted.entry));
      const staged = stageOf(planned.path, id);
      const written = yield* stage(staged, bytes);
      if (written._tag !== "Staged") {
        yield* removeFile(staged);
        return yield* settle(id, written._tag === "Refused" ? "read_only" : "stage_failed", Effect.fail<CatalogError>(written._tag === "Refused" ? { _tag: "ReadOnly" } : { _tag: "OutcomeUnknown" }));
      }
      yield* reached("connect:staged");
      const { generation } = written;
      yield* journal.advance(id, "staged", generation);
      yield* reached("connect:recorded");
      yield* Effect.tapError(observedBy(id, ready), () => removeFile(staged));
      const linked = yield* publishVacant(staged, planned.path);
      yield* reached("connect:linked");
      if (linked._tag !== "Linked") {
        yield* removeFile(staged);
        const winner = yield* observedBy(id, look(client, planned.path));
        const kind = kindOf(winner, wanted.fingerprint);
        if (kind === "own_fingerprint") return yield* settle(id, "already_configured", Effect.succeed({ state: "already_configured" as const, destination: planned.path }));
        if (kind === "foreign_entry") return yield* occupied(client, planned.path, id, winner, wanted);
        return yield* settle(id, "existing_file", Effect.succeed(managed(planned.path, "existing_file", addStep(client, wanted))));
      }
      yield* removeFile(staged);
      const { kind } = yield* lookOrForeign(client, planned.path, wanted.fingerprint);
      yield* reached("connect:observed");
      if (kind === "own_fingerprint") {
        yield* journal.finish(id, { phase: "applied", outcome: kind, receipt: { ...planned, id, generation, state: "applied" } });
        return { state: "applied", receipt: id, destination: planned.path, readiness: "unverified", next: client.after };
      }
      yield* journal.finish(id, { phase: "unresolved", outcome: kind });
      return { state: "unresolved", operation: id, destination: planned.path, observed: kind, step: addStep(client, wanted) };
    });

  const profileIn: Configurator["profileIn"] = (client) =>
    Effect.gen(function* () {
      const target = yield* targetOf(client, yield* journal.latestReceipt(osUser, readersOf(system, client), alias));
      const observed = yield* observe(target.path);
      if (observed._tag !== "Present") return undefined;
      const decoded = decodeDocument(client.format, new TextDecoder().decode(observed.bytes));
      if (decoded._tag === "Invalid") return undefined;
      const outdated = isOutdated(decoded.entry);
      if (!outdated && argumentAfter(decoded.entry, "--installation") !== installation) return undefined;
      const profile = argumentAfter(decoded.entry, "--client-profile") ?? (outdated ? defaultProfile : undefined);
      return isProfile(profile) ? profile : undefined;
    }).pipe(Effect.orElseSucceed(() => undefined));

  const contentsIn = sharedContents(settings.contents);

  const registration: Configurator["registration"] = (client, admits) =>
    Effect.gen(function* () {
      if (settings.command === undefined) return unknownRegistration;
      const target = yield* targetOf(client, yield* journal.latestReceipt(osUser, readersOf(system, client), alias));
      const contents = yield* contentsIn(target.path);
      if (contents._tag === "Absent") return { state: "absent" as const };
      if (contents._tag === "Unreadable") return unknownRegistration;
      const decoded = decodeDocument(client.format, contents.text);
      if (decoded._tag === "Invalid") return unknownRegistration;
      if (decoded.entry === undefined) return { state: "absent" as const };
      const named = argumentAfter(decoded.entry, "--client-profile");
      if (isOutdated(decoded.entry)) {
        const profile = isProfile(named) ? named : defaultProfile;
        return { state: "other_installation" as const, profile, step: argumentsStep(client, yield* intended(client, profile)) };
      }
      if (!isProfile(named) || fingerprintOf(decoded.entry) !== (yield* intended(client, named)).fingerprint || !(yield* admits(named))) return { state: "changed" as const };
      return { state: "valid" as const, profile: named };
    }).pipe(
      Effect.timeoutOption(registrationWithin),
      Effect.map(Option.getOrElse(() => unknownRegistration)),
      Effect.orElseSucceed(() => unknownRegistration),
    );

  const connecting: Configurator["connect"] = ({ client, profile, ready = Effect.void }) =>
    Effect.gen(function* () {
      const wanted = yield* intended(client, profile);
      if (destinationOf(client, system, settings.surroundings) === undefined) return yield* Effect.fail<CatalogError>({ _tag: "ConfigUnreadable" });
      const latest = yield* journal.latestReceipt(osUser, readersOf(system, client), alias);
      const receipt = latest?.state === "applied" ? latest : undefined;
      const target = yield* targetOf(client, latest);
      const planned: Planned = { ...target, kind: "connect", program: client.id, installation, fingerprint: wanted.fingerprint, target: command, receipt: receipt?.id };
      const id = yield* journal.claim(planned);
      yield* reached("connect:intent");
      const unreported = yield* journal.unreported(target);
      if (unreported !== undefined) return yield* settle(id, "reported", Effect.succeed(unresolvedOf(unreported, addStep(client, wanted))));
      const seen = yield* observedBy(id, look(client, target.path));
      if (receipt !== undefined && seen._tag === "File" && seen.fingerprint !== undefined) {
        if (seen.fingerprint !== receipt.fingerprint && seen.outdated) return yield* occupied(client, target.path, id, seen, wanted);
        if (seen.fingerprint !== receipt.fingerprint) return yield* settle(id, "changed", Effect.fail<CatalogError>({ _tag: "ClientRegistrationChanged", receipt: receipt.id }));
        if (receipt.fingerprint !== wanted.fingerprint) return yield* settle(id, "replacement", Effect.succeed(managed(target.path, "replacement", addStep(client, wanted))));
        return yield* settle(id, "already_registered", Effect.succeed({ state: "already_registered" as const, receipt: receipt.id, destination: target.path, readiness: "unverified" as const, next: client.after }));
      }
      if (receipt !== undefined) yield* journal.retire(receipt.id);
      if (seen._tag === "File") {
        if (seen.fingerprint === wanted.fingerprint) return yield* settle(id, "already_configured", Effect.succeed({ state: "already_configured" as const, destination: target.path }));
        if (seen.fingerprint !== undefined) return yield* occupied(client, target.path, id, seen, wanted);
        return yield* settle(id, "existing_file", Effect.succeed(managed(target.path, "existing_file", addStep(client, wanted))));
      }
      if (!seen.directory) return yield* settle(id, "missing_directory", Effect.succeed(managed(target.path, "missing_directory", addStep(client, wanted))));
      if (!(yield* settings.qualifies(client, "creation", target.path))) return yield* settle(id, "no_qualified_operation", Effect.succeed(managed(target.path, "no_qualified_operation", addStep(client, wanted))));
      return yield* publish(client, planned, id, wanted, ready);
    });

  const connect: Configurator["connect"] = (request) => Effect.tap(connecting(request), () => request.ready ?? Effect.void);

  const verifyAside = (client: LocalClient, file: string, id: string, receipt: Receipt): Effect.Effect<Undone, CatalogError> =>
    Effect.gen(function* () {
      const aside = asideOf(file, id);
      const held = yield* generationAt(aside);
      yield* reached("undo:verified");
      if (held === receipt.generation) {
        yield* removeFile(aside);
        yield* journal.finish(id, { phase: "undone", outcome: "removed", receiptState: { id: receipt.id, state: "removed" } });
        return { state: "removed", receipt: receipt.id, destination: file };
      }
      const restored = yield* publishVacant(aside, file);
      const back = restored._tag === "Linked" || (yield* inodeOf(aside)) === (yield* inodeOf(file));
      if (back) {
        yield* removeFile(aside);
        return yield* settle(id, "changed", Effect.fail<CatalogError>({ _tag: "ClientRegistrationChanged", receipt: receipt.id }));
      }
      yield* journal.finish(id, { phase: "unresolved", outcome: "foreign_entry" });
      return { state: "unresolved", operation: id, destination: file, observed: "foreign_entry", step: removeStep(client) };
    });

  const remove = (client: LocalClient, file: string, id: string, receipt: Receipt): Effect.Effect<Undone, CatalogError> =>
    Effect.gen(function* () {
      const moved = yield* moveAside(file, asideOf(file, id));
      yield* reached("undo:moved");
      if (moved._tag === "Gone") {
        yield* journal.finish(id, { phase: "settled", outcome: "absent", receiptState: { id: receipt.id, state: "absent" } });
        return { state: "already_absent", destination: file, receipt: receipt.id };
      }
      if (moved._tag === "Failed") return yield* settle(id, "move_failed", Effect.succeed({ ...managed(file, "shared_file", removeStep(client)), receipt: receipt.id }));
      yield* journal.advance(id, "removed", receipt.generation);
      yield* reached("undo:removed");
      return yield* verifyAside(client, file, id, receipt);
    });

  const undo: Configurator["undo"] = ({ client }) =>
    Effect.gen(function* () {
      const latest = yield* journal.latestReceipt(osUser, readersOf(system, client), alias);
      const receipt = latest === undefined || latest.state === "absent" ? undefined : latest;
      const target = yield* targetOf(client, latest);
      const planned: Planned = { ...target, kind: "undo", program: client.id, installation, fingerprint: receipt?.fingerprint ?? "", target: command, receipt: receipt?.id };
      const id = yield* journal.claim(planned);
      yield* reached("undo:intent");
      const unreported = yield* journal.unreported(target);
      if (unreported !== undefined) return yield* settle(id, "reported", Effect.succeed(unresolvedOf(unreported, removeStep(client))));
      if (receipt?.state === "removed") return yield* settle(id, "removed", Effect.succeed({ state: "removed" as const, receipt: receipt.id, destination: target.path }));
      const seen = yield* observedBy(id, look(client, target.path));
      const owned = receipt === undefined ? {} : { receipt: receipt.id };
      if (seen._tag === "Absent" || seen.fingerprint === undefined) {
        if (receipt !== undefined) yield* journal.retire(receipt.id);
        return yield* settle(id, "absent", Effect.succeed({ state: "already_absent" as const, destination: target.path, ...owned }));
      }
      if (receipt === undefined) return yield* settle(id, "unowned", Effect.succeed(managed(target.path, "shared_file", removeStep(client))));
      const bound = receipt.osUser === osUser && receipt.installation === installation && receipt.target === command && seen.fingerprint === receipt.fingerprint;
      if (!bound) return yield* settle(id, "changed", Effect.fail<CatalogError>({ _tag: "ClientRegistrationChanged", receipt: receipt.id }));
      if (seen.generation !== receipt.generation) return yield* settle(id, "shared_file", Effect.succeed({ ...managed(target.path, "shared_file", removeStep(client)), ...owned }));
      if (!(yield* settings.qualifies(client, "removal", target.path))) return yield* settle(id, "no_qualified_operation", Effect.succeed({ ...managed(target.path, "no_qualified_operation", removeStep(client)), ...owned }));
      return yield* remove(client, target.path, id, receipt);
    });

  const reconcileConnect = (operation: Operation, client: LocalClient) =>
    Effect.gen(function* () {
      const { generation } = operation;
      yield* removeFile(stageOf(operation.path, operation.id));
      yield* reached("recover:unstaged");
      const { kind } = yield* lookOrForeign(client, operation.path, operation.fingerprint);
      const attributable = generation !== undefined && (yield* inodeOf(operation.path)) === identityOf(generation) && kind === "own_fingerprint";
      if (attributable) return yield* journal.finish(operation.id, { phase: "applied", outcome: kind, receipt: { ...operation, generation, state: "applied" } });
      yield* journal.finish(operation.id, { phase: "unresolved", outcome: kind });
    });

  const reconcileUndo = (operation: Operation, client: LocalClient) =>
    Effect.gen(function* () {
      const receipt = operation.receipt === undefined ? undefined : yield* journal.receipt(operation.receipt);
      const moved = (yield* inodeOf(asideOf(operation.path, operation.id))) !== undefined;
      if (receipt !== undefined && moved) return yield* Effect.asVoid(Effect.exit(verifyAside(client, operation.path, operation.id, receipt)));
      if (receipt !== undefined && operation.phase === "removed") return yield* journal.finish(operation.id, { phase: "undone", outcome: "removed", receiptState: { id: receipt.id, state: "removed" } });
      const { kind } = yield* lookOrForeign(client, operation.path, operation.fingerprint);
      yield* journal.finish(operation.id, { phase: "unresolved", outcome: kind });
    });

  const reconcileOne = (operation: Operation) => {
    const client = localClients.find(({ id }) => id === operation.program);
    if (client === undefined) return journal.finish(operation.id, { phase: "unresolved", outcome: "foreign_entry" });
    return operation.kind === "connect" ? reconcileConnect(operation, client) : reconcileUndo(operation, client);
  };

  const leftOpen = (operation: Operation) => (defect: unknown) =>
    isRefusal(defect) ? Effect.logWarning(`client operation ${operation.id} stays open: the system refused access to its folder`) : Effect.die(defect);

  const reconcile = Effect.flatMap(journal.open, (operations) => Effect.forEach(operations, (operation) => Effect.catchDefect(reconcileOne(operation), leftOpen(operation)), { discard: true }));

  return { profileIn, registration, connect, undo, reconcile };
};
