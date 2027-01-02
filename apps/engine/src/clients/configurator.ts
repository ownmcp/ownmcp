import path from "node:path";
import { alias, type AlsoThere, type Connected, type Launch, launchOf, type LeftReason, type LocalClient, localClients, type ManagedReason, type ObservedKind, type Operation as ClientOperation, type Place, type Registration, type Step, type System, type UncertainReason, type Undone } from "@ownmcp.dev/actions/clients";
import type { ClientProfile } from "@ownmcp.dev/actions/registry";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { defaultProfile, ProfileId } from "@ownmcp.dev/contracts/profile";
import { traceOf } from "@ownmcp.dev/core/log";
import { Context, Deferred, Duration, Effect, Option, Result, Schema, Semaphore } from "effect";
import { bundledIn, bundleOf, dropBundle, extensionId, launchIn, writeBundle } from "./bundle.ts";
import { argumentAfter, argumentsOf, argumentsText, commandOf, decodeDocument, decodeLoosely, digestOf, entryText, fingerprintOf, type Fingerprints, type Form, isSwitchedOff, type Room, serversText, serverText } from "./document.ts";
import { asideOf, type Contents, filesThrough, identityOf, isRefusal, type Observed, sharedContents, Silent, stageOf } from "./files.ts";
import { type Finish, type Journal, type Operation, type Planned, type Receipt, type Target, type UndoWanted, undoWantedIn } from "./journal.ts";
import { destinationOf, resolve, type Surroundings } from "./places.ts";
import type { Write } from "./programs.ts";
import type { Reach } from "./reach.ts";

export type Point = "connect:intent" | "connect:staged" | "connect:recorded" | "connect:linked" | "connect:observed" | "connect:asked" | "connect:changed" | "undo:asked" | "undo:changed" | "recover:unstaged" | "undo:intent" | "undo:moved" | "undo:removed" | "undo:verified";

export type Settings = {
  readonly journal: Journal;
  readonly system: System;
  readonly surroundings: Surroundings;
  readonly osUser: string;
  readonly installation: string;
  readonly command: string | undefined;
  readonly unsupported: (client: LocalClient) => Effect.Effect<string | undefined>;
  readonly qualifies: (client: LocalClient, operation: ClientOperation, destination: string) => Effect.Effect<boolean>;
  readonly write: Write;
  readonly answers: (launch: Launch) => Effect.Effect<boolean>;
  readonly bundle: string;
  readonly reach: Reach;
  readonly later: (work: Effect.Effect<void>) => Effect.Effect<void>;
  readonly vendorWait?: number;
  readonly formerWait?: number;
  readonly retryAfter?: number;
  readonly reached?: (point: Point) => Effect.Effect<void>;
  readonly contents?: (file: string) => Promise<Contents>;
};

export type Named = { readonly named: ReadonlyArray<string>; readonly unread: boolean };

export type Configurator = {
  readonly profilesIn: (client: LocalClient) => Effect.Effect<Named>;
  readonly formerProfilesIn: (client: LocalClient) => Effect.Effect<Named, CatalogError>;
  readonly registration: (client: LocalClient, profiles: { readonly chosen: string; readonly find: (profile: string) => Effect.Effect<Option.Option<Pick<ClientProfile, "disconnected">>> }) => Effect.Effect<Registration>;
  readonly connect: (request: { readonly client: LocalClient; readonly profile: string; readonly ready?: Effect.Effect<void, CatalogError> }) => Effect.Effect<Connected, CatalogError>;
  readonly undo: (request: { readonly client: LocalClient; readonly onlyOn?: ReadonlyArray<string> }) => Effect.Effect<Undone, CatalogError>;
  readonly reconcile: Effect.Effect<void, CatalogError>;
};

type Refused = CatalogError | Silent;

type Waiting = { readonly operation: string; readonly program: string; readonly waits: Operation["kind"]; readonly isAway: boolean; readonly settle: (isAsked: boolean) => Effect.Effect<boolean> };

type Attempt = "settled" | "away" | "failed";

type Undoing = { readonly client: LocalClient; readonly onlyOn?: ReadonlyArray<string> | undefined; readonly triesLeft?: number };

export const ClientConfigurator = Context.Reference<Effect.Effect<Configurator, CatalogError>>("ownmcp/engine/ClientConfigurator", { defaultValue: () => Effect.fail({ _tag: "StoreRefused" }) });

type Entry = { readonly [name: string]: Schema.Json };

type Held = { readonly file: string; readonly reason: ManagedReason; readonly step: Step; readonly entry: Schema.Json | undefined };

type Intended = { readonly launch: Launch; readonly entry: Entry; readonly fingerprint: string; readonly registered?: string | undefined };

type Seen = { readonly _tag: "Absent"; readonly directory: boolean } | { readonly _tag: "File"; readonly fingerprint: string | undefined; readonly entry: Schema.Json | undefined; readonly others: Fingerprints; readonly noted: boolean; readonly form: Form; readonly room: Room; readonly digest: string; readonly generation: string | undefined };

type Present = Extract<Seen, { readonly _tag: "File" }>;

const askedVendor = "vendor";

const neverRemoved = "";

const vendorWait = 30_000;

const formerWait = 3000;

const retryAfter = 30_000;

const longestRetry = 10;

const lateTries = 3;

const fingerprintIn = (seen: Seen) => (seen._tag === "File" ? seen.fingerprint : undefined);

const formIn = (seen: Seen | undefined) => (seen?._tag === "File" ? seen.form : "plain");

const affected = (changed: ReadonlyArray<string>) => (changed.length === 0 ? {} : { changed });

const registrationWithin = Duration.seconds(1);

export const unknownRegistration: Registration = { state: "unknown" };

const sameDestination = (system: System, client: LocalClient) => (other: LocalClient) =>
  other.format.format === client.format.format && JSON.stringify(other.systems[system].destination) === JSON.stringify(client.systems[system].destination);

const definitions: ReadonlyArray<LocalClient> = localClients;

const writerOf = (system: System, client: LocalClient) => definitions.filter(sameDestination(system, client)).find(({ writer }) => writer !== undefined);

export const readersOf = (system: System, client: LocalClient) => localClients.filter(sameDestination(system, client)).map(({ id }) => id);

export const programFor = (system: System, client: LocalClient) => readersOf(system, client)[0] ?? client.id;

const observedOf = (outcome: string | undefined): ObservedKind => (outcome === "own_fingerprint" || outcome === "foreign_entry" ? outcome : "absent");

const kindOf = (seen: Seen, fingerprint: string): ObservedKind => (seen._tag === "Absent" || seen.fingerprint === undefined ? "absent" : seen.fingerprint === fingerprint ? "own_fingerprint" : "foreign_entry");

const launchFlags = ["--client-profile", "--installation"];

const isProfile = Schema.is(ProfileId);

const programIn = (system: System, command: Schema.Json | undefined) => (typeof command !== "string" ? undefined : system === "win32" ? path.win32.basename(command.toLowerCase(), ".exe") : path.posix.basename(command, ".exe"));

const isServed = (entry: Schema.Json | undefined, { command, args }: Launch) =>
  !isSwitchedOff(entry) && commandOf(entry) === command && argumentsOf(entry, launchFlags).length === args.length && launchFlags.every((flag) => argumentAfter(entry, flag) === argumentAfter({ args }, flag));

const removedBy = (receipt: string | undefined): Finish => ({ phase: "undone", outcome: "removed", ...(receipt === undefined ? {} : { receiptState: { id: receipt, state: "removed" } }) });

const connectedBy = (operation: Planned & { readonly id: string }): Finish => ({
  phase: "applied",
  outcome: "own_fingerprint",
  receipt: { ...operation, generation: neverRemoved, state: "applied" },
  ...(operation.receipt === undefined ? {} : { receiptState: { id: operation.receipt, state: "absent" } }),
});

const addExtension: Step = { kind: "add", key: "OwnMCP", after: "Then start a new chat in Claude." };

const removeExtension: Step = { kind: "remove", key: "OwnMCP", after: "Claude then no longer starts OwnMCP." };

const managed = (destination: string, reason: ManagedReason, step: Step) => ({ state: "client_managed" as const, destination, reason, step });

const byHandOnly = ({ command: _, ...step }: Step): Step => step;

export const leftBecause = (error: CatalogError): LeftReason => {
  if (error._tag === "ClientRegistrationChanged") return "changed";
  return error._tag === "ConfigUnreadable" || error._tag === "InvalidConfig" ? "unreadable" : "failed";
};

const uncertain: { readonly [reason in UncertainReason]: CatalogError } = { unreadable: { _tag: "ConfigUnreadable" }, changed: { _tag: "ClientRegistrationChanged" } };

export const makeConfigurator = (settings: Settings): Configurator => {
  const { journal, system, osUser, installation } = settings;
  const command = settings.command ?? "";
  const reached = settings.reached ?? (() => Effect.void);
  const { observe, generationAt, inodeOf, isLinked, mayWrite, stage, publishVacant, removeFile, moveAside, isSameFile, contents } = filesThrough(settings.reach.answers);
  const waiting = new Map<string, Waiting>();
  const encoder = new TextEncoder();

  const isBare = (client: LocalClient, entry: Schema.Json | undefined) => {
    const [program, profile, named] = [commandOf(entry), ...launchFlags.map((flag) => argumentAfter(entry, flag))];
    return entry !== undefined && typeof program === "string" && typeof profile === "string" && typeof named === "string" && fingerprintOf(entry) === fingerprintOf(client.entries.stdio(launchOf(program, profile, named)));
  };

  const isWritten = (client: LocalClient, entry: Schema.Json | undefined) => commandOf(entry) === command && isBare(client, entry);

  const isOwn = (entry: Schema.Json | undefined) => {
    const profile = argumentAfter(entry, "--client-profile");
    return settings.command !== undefined && typeof profile === "string" && isServed(entry, launchOf(settings.command, profile, installation));
  };

  const isOutdated = (entry: Schema.Json | undefined) => isOwn(entry) || (settings.command !== undefined && commandOf(entry) === settings.command && argumentAfter(entry, "--installation") !== installation);

  const seenOf = (client: LocalClient, observed: Observed, decode = decodeDocument): Effect.Effect<Seen, CatalogError> => {
    if (observed._tag === "Absent") return Effect.succeed(observed);
    if (observed._tag === "Unreadable") return Effect.fail({ _tag: "ConfigUnreadable" });
    const decoded = decode(client.format, new TextDecoder().decode(observed.bytes));
    if (decoded._tag === "Invalid") return Effect.fail({ _tag: "InvalidConfig", reason: decoded.reason });
    return Effect.succeed({ _tag: "File", fingerprint: decoded.entry === undefined ? undefined : fingerprintOf(decoded.entry), entry: decoded.entry, others: decoded.others, noted: decoded.noted, form: decoded.form, room: decoded.room, digest: digestOf(observed.bytes), generation: observed.generation });
  };

  const look = (client: LocalClient, file: string) => Effect.flatMap(observe(file), (observed) => seenOf(client, observed));

  const unlessSilent = <A>(work: Effect.Effect<A, Refused>): Effect.Effect<A | undefined, Silent> =>
    work.pipe(
      Effect.catch((error) => (error._tag === "Silent" ? Effect.fail(error) : Effect.succeed(undefined))),
      Effect.catchDefect(() => Effect.succeed(undefined)),
    );

  const lookOrForeign = (client: LocalClient, file: string, fingerprint: string) =>
    Effect.map(unlessSilent(look(client, file)), (seen) => (seen === undefined ? { seen, kind: "foreign_entry" as const } : { seen, kind: kindOf(seen, fingerprint) }));

  const commandsFor = (client: LocalClient, seen: Seen | undefined) => (formIn(seen) === "inline" ? (writerOf(system, client) ?? client).commands : client.commands?.overwrites ? undefined : client.commands);

  const textFor = ({ format }: LocalClient, { entry }: Intended, seen?: Seen): Pick<Step, "entry" | "place"> => {
    if (format.format === "toml") return { entry: entryText(format, entry) };
    if (seen?._tag === "Absent" || seen?.room === "file") return { entry: entryText(format, entry), place: "whole_file" };
    if (seen?.room === "notes") return { entry: entryText(format, entry) };
    if (seen?.room === "braces" || seen?.room === "settings") return { entry: serversText(format, entry, seen.room === "settings"), place: "start_of_file" };
    if (seen?.entry !== undefined) return { entry: serverText(format, entry, false) };
    return { entry: serverText(format, entry, Object.keys(seen?.others ?? {}).some((name) => name.startsWith(`${format.key[0]}.`))), place: "start_of_servers" };
  };

  const addStep = (client: LocalClient, wanted: Intended, seen?: Seen): Step => {
    const commands = commandsFor(client, seen);
    return { kind: "add", key: client.format.key.join("."), ...textFor(client, wanted, seen), ...(commands === undefined ? {} : { command: commands.add.stdio(wanted.launch) }), after: client.after };
  };

  const argumentsStep = (client: LocalClient, { launch }: Intended): Step => ({ kind: "add", key: [...client.format.key, "args"].join("."), entry: argumentsText(launch.args), after: client.after });

  const isWhole = (client: LocalClient, { registered }: Intended, { entry, fingerprint, form }: Present) => form === "plain" && isBare(client, entry) && (fingerprint === registered || (client.writer === "commands" && isWritten(client, entry)));

  const replaceStep = (client: LocalClient, wanted: Intended, seen: Present): Step => {
    if (!isWhole(client, wanted, seen)) return argumentsStep(client, wanted);
    const commands = client.writer === "commands" ? commandsFor(client, seen) : undefined;
    return { ...addStep(client, wanted, seen), ...(commands === undefined ? {} : { commandBefore: commands.remove }) };
  };

  const removeStep = (client: LocalClient, seen?: Seen): Step => {
    const commands = commandsFor(client, seen);
    return { kind: "remove", key: client.format.key.join("."), ...(commands === undefined ? {} : { command: commands.remove }), after: client.after };
  };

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

  const observedBy = <A>(id: string, work: Effect.Effect<A, Refused>) => Effect.tapError(work, (error) => (error._tag === "Silent" ? Effect.void : journal.finish(id, { phase: "settled", outcome: error._tag })));

  const unresolvedOf = (operation: Operation, step: Step) => ({ state: "unresolved" as const, operation: operation.id, destination: operation.path, observed: observedOf(operation.outcome), step });

  const occupied = (client: LocalClient, destination: string, id: string, seen: Seen, wanted: Intended): Effect.Effect<Connected, Refused> => {
    if (seen._tag === "File" && isServed(seen.entry, wanted.launch)) return settle(id, "already_configured", Effect.succeed({ state: "already_configured" as const, destination }));
    if (seen._tag === "File" && isOutdated(seen.entry)) return settle(id, "replacement", Effect.succeed(managed(destination, "replacement", replaceStep(client, wanted, seen))));
    return settle(id, "name_in_use", Effect.fail<CatalogError>({ _tag: "NameInUse" }));
  };

  const bytesFor = (client: LocalClient, { entry }: Intended) => encoder.encode(entryText(client.format, entry));

  const replaced = (client: LocalClient, planned: Planned, id: string, seen: Present, wanted: Intended, old: Receipt): Effect.Effect<Connected, Refused> => {
    const configured = { state: "already_configured" as const, destination: planned.path };
    if (seen.fingerprint === wanted.fingerprint) {
      const generation = (seen.digest === digestOf(bytesFor(client, wanted)) ? seen.generation : undefined) ?? neverRemoved;
      return Effect.as(journal.finish(id, { phase: "settled", outcome: "already_configured", receipt: { ...planned, id, generation, state: "applied" }, receiptState: { id: old.id, state: "absent" } }), configured);
    }
    if (isServed(seen.entry, wanted.launch)) return settle(id, "already_configured", Effect.succeed(configured));
    return settle(id, "changed", Effect.fail<CatalogError>({ _tag: "ClientRegistrationChanged", receipt: old.id }));
  };

  const tested = (launch: Launch) => Effect.flatMap(settings.answers(launch), (answers) => (answers ? Effect.void : Effect.fail<CatalogError>({ _tag: "InstalledCommandFailed" })));

  const preparedBy = (ready: Effect.Effect<void, CatalogError>, { launch }: Intended) => Effect.andThen(ready, Effect.andThen(Effect.tapError(tested(launch), () => ready), ready));

  const byHand = (client: LocalClient, destination: string, id: string, seen: Seen, wanted: Intended, changed: ReadonlyArray<string> = []) => {
    const [reason, step] =
      seen._tag === "File" && seen.fingerprint !== undefined
        ? (["replacement", replaceStep(client, wanted, seen)] as const)
        : [seen._tag === "File" ? "existing_file" : seen.directory ? "no_qualified_operation" : "missing_directory", addStep(client, wanted, seen)] as const;
    return settle(id, reason, Effect.succeed({ ...managed(destination, reason, step), ...affected(changed) }));
  };

  const vendorFor = (client: LocalClient, destination: string) =>
    Effect.gen(function* () {
      const writer = writerOf(system, client);
      if (writer === undefined || !(yield* mayWrite(destination)) || destination !== destinationOf(client, system, settings.surroundings)) return undefined;
      if (writer.commands?.replacesLink && (yield* isLinked(destination))) return undefined;
      return (yield* settings.qualifies(writer, "vendorWrite", destination)) ? writer : undefined;
    });

  const changedBy = (vendor: LocalClient, destination: string, first: Seen, launches: ReadonlyArray<Launch | undefined>) =>
    Effect.gen(function* () {
      const until = Date.now() + (settings.vendorWait ?? vendorWait);
      let after = yield* look(vendor, destination);
      if (fingerprintIn(after) !== fingerprintIn(first) || formIn(after) !== "plain") return { after, changed: [] };
      for (const launch of launches) {
        const others = after._tag === "File" ? after.others : {};
        yield* settings.write(vendor, { file: destination, launch, expected: fingerprintIn(after), until });
        const seen = yield* unlessSilent(look(vendor, destination));
        if (seen === undefined) return { after: undefined, changed: Object.keys(others) };
        after = seen;
        const left = after._tag === "File" ? after.others : {};
        const changed = Object.keys(others).filter((name) => left[name] !== others[name]);
        if (changed.length > 0 || (launch === undefined && fingerprintIn(after) !== undefined)) return { after, changed };
      }
      return { after, changed: [] };
    });

  const ended = (id: string, destination: string, after: Seen | undefined, changed: ReadonlyArray<string>, step: Step, error: CatalogError) => {
    const observed: ObservedKind = after === undefined ? "unreadable" : "foreign_entry";
    if (after !== undefined && changed.length === 0) return settle(id, observed, Effect.fail(error));
    return settle(id, observed, Effect.succeed({ state: "unresolved" as const, operation: id, destination, observed, step, ...affected(changed) }));
  };

  const throughVendor = (client: LocalClient, vendor: LocalClient, planned: Planned, id: string, seen: Seen, wanted: Intended, ready: Effect.Effect<void, CatalogError>): Effect.Effect<Connected, Refused> =>
    Effect.gen(function* () {
      yield* observedBy(id, preparedBy(ready, wanted));
      yield* observedBy(id, journal.advance(id, "staged", askedVendor));
      yield* reached("connect:asked");
      const replaces = fingerprintIn(seen) !== undefined && vendor.writer === "commands";
      const { after, changed } = yield* observedBy(id, changedBy(vendor, planned.path, seen, [...(replaces ? [undefined] : []), wanted.launch]));
      yield* reached("connect:changed");
      if (after?._tag === "File" && after.fingerprint !== undefined && isServed(after.entry, wanted.launch)) {
        yield* journal.finish(id, connectedBy({ ...planned, id, fingerprint: after.fingerprint }));
        return { state: "applied", receipt: id, destination: planned.path, readiness: "unverified", next: client.after, ...affected(changed) };
      }
      if (after !== undefined && (fingerprintIn(after) === undefined || fingerprintIn(after) === fingerprintIn(seen))) return yield* byHand(client, planned.path, id, after, wanted, changed);
      return yield* ended(id, planned.path, after, changed, addStep(client, wanted), { _tag: "NameInUse" });
    });

  const publish = (client: LocalClient, planned: Planned, id: string, wanted: Intended, ready: Effect.Effect<void, CatalogError>): Effect.Effect<Connected, Refused> =>
    Effect.gen(function* () {
      const bytes = bytesFor(client, wanted);
      const staged = stageOf(planned.path, id);
      const written = yield* stage(staged, bytes);
      if (written._tag !== "Staged") {
        yield* removeFile(staged);
        if (written._tag === "StorageFull") return yield* settle(id, "storage_full", Effect.fail(written));
        return yield* settle(id, written._tag === "Refused" ? "read_only" : "stage_failed", Effect.fail<CatalogError>(written._tag === "Refused" ? { _tag: "ReadOnly" } : { _tag: "NotSaved" }));
      }
      yield* reached("connect:staged");
      const { generation } = written;
      yield* observedBy(id, Effect.tapError(journal.advance(id, "staged", generation), () => removeFile(staged)));
      yield* reached("connect:recorded");
      yield* Effect.tapError(observedBy(id, preparedBy(ready, wanted)), () => removeFile(staged));
      const linked = yield* publishVacant(staged, planned.path);
      yield* reached("connect:linked");
      if (linked._tag !== "Linked") {
        yield* removeFile(staged);
        if (linked._tag === "StorageFull") return yield* settle(id, "storage_full", Effect.fail(linked));
        const winner = yield* observedBy(id, look(client, planned.path));
        const kind = kindOf(winner, wanted.fingerprint);
        if (kind === "own_fingerprint") return yield* settle(id, "already_configured", Effect.succeed({ state: "already_configured" as const, destination: planned.path }));
        if (kind === "foreign_entry") return yield* occupied(client, planned.path, id, winner, wanted);
        return yield* settle(id, "existing_file", Effect.succeed(managed(planned.path, "existing_file", addStep(client, wanted, winner))));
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

  const contentsIn = contents(sharedContents(settings.contents));

  const hasExtensions = (client: LocalClient) => client.systems[system].extensions !== undefined;

  const entriesOf = (client: LocalClient, text: string): ReadonlyArray<Schema.Json | undefined> => {
    const decoded = decodeLoosely(client.format, text.replace(/^\uFEFF/u, ""));
    if (decoded._tag === "Invalid") return [undefined];
    return decoded.entry === undefined ? [] : [decoded.entry];
  };

  const elsewhereIn = (client: LocalClient, files: ReadonlyArray<string> = []) => {
    const readOnly: ReadonlyArray<Place> = client.systems[system].readOnly ?? [];
    const extensions: ReadonlyArray<Place> = client.systems[system].extensions ?? [];
    const at = (place: Place, ...names: ReadonlyArray<string>) => {
      const found = resolve(system, settings.surroundings, place);
      return found === undefined ? [] : [path.join(found, ...names)];
    };
    const read = (file: string, entriesIn: (text: string) => ReadonlyArray<Schema.Json | undefined>, managedBy: Pick<Held, "reason" | "step">) =>
      Effect.map(contentsIn(file), (contents): ReadonlyArray<Held> => {
        if (contents._tag === "Absent") return [];
        return (contents._tag === "Present" ? entriesIn(contents.text) : [undefined]).map((entry) => ({ file, entry, ...managedBy }));
      });
    return Effect.map(
      Effect.all([
        ...[...files, ...readOnly.flatMap((place) => at(place))].map((file) => read(file, (text) => entriesOf(client, text), { reason: "shared_file", step: removeStep(client) })),
        ...extensions.flatMap((place) => at(place, extensionId, "manifest.json")).map((file) => read(file, (text) => [launchIn(text)], { reason: "extension", step: removeExtension })),
      ]),
      (held) => held.flat(),
    );
  };

  const entryElsewhere = (client: LocalClient, isOpen: (entry: Schema.Json | undefined) => Effect.Effect<boolean>) =>
    Effect.gen(function* () {
      const entries = (yield* elsewhereIn(client)).map(({ entry }) => entry);
      const ours = entries.filter(isOwn);
      const [found = ours[0]] = yield* Effect.filter(ours, isOpen);
      return found === undefined && entries.includes(undefined) ? yield* Effect.fail(uncertain.unreadable) : (found ?? entries[0]);
    });

  const profileOf = (entry: Schema.Json | undefined) => {
    if (settings.command === undefined || programIn(system, commandOf(entry)) !== programIn(system, settings.command)) return undefined;
    const named = argumentAfter(entry, "--client-profile") ?? defaultProfile;
    return isProfile(named) ? named : undefined;
  };

  const startsThis = (entry: Schema.Json | undefined) => {
    const named = argumentAfter(entry, "--installation");
    return profileOf(entry) !== undefined && (named === undefined || named === installation);
  };

  const settingsEntryIn = (client: LocalClient) =>
    Effect.gen(function* () {
      const file = destinationOf(client, system, settings.surroundings);
      if (file === undefined) return undefined;
      const seen = yield* seenOf(client, yield* observe(file), decodeLoosely);
      return seen._tag === "File" ? seen.entry : undefined;
    });

  const profilesIn: Configurator["profilesIn"] = (client) =>
    Effect.gen(function* () {
      const current = destinationOf(client, system, settings.surroundings);
      yield* settings.reach.askAgain;
      if (current !== undefined) yield* Effect.catchCause(journal.remember(osUser, client.id, alias, current), () => Effect.void);
      const written = yield* Effect.option(settingsEntryIn(client));
      const held = yield* elsewhereIn(client);
      const named = [Option.getOrUndefined(written), ...held.map(({ entry }) => entry)].map(profileOf).filter((profile) => profile !== undefined);
      return { named: [...new Set(named)], unread: Option.isNone(written) || held.some(({ entry }) => entry === undefined) };
    });

  const formerProfilesIn: Configurator["formerProfilesIn"] = (client) =>
    Effect.gen(function* () {
      const current = destinationOf(client, system, settings.surroundings);
      const files = (yield* journal.pathsOf(osUser, readersOf(system, client), alias)).filter((file) => file !== current);
      const read = yield* Effect.forEach(files, (file) => Effect.timeoutOption(contentsIn(file), settings.formerWait ?? formerWait), { concurrency: "unbounded" });
      const entries = read.flatMap((contents) => {
        if (Option.isNone(contents) || contents.value._tag === "Unreadable") return [undefined];
        return contents.value._tag === "Absent" ? [] : entriesOf(client, contents.value.text);
      });
      return { named: [...new Set(entries.map(profileOf).filter((profile) => profile !== undefined))], unread: entries.includes(undefined) };
    });

  const throughExtension = (client: LocalClient, id: string, wanted: Intended, ready: Effect.Effect<void, CatalogError>): Effect.Effect<Connected, Refused> =>
    Effect.gen(function* () {
      const held = (yield* elsewhereIn(client)).find(({ entry }) => entry !== undefined && isServed(entry, wanted.launch));
      if (held !== undefined) return yield* settle(id, "already_configured", Effect.succeed({ state: "already_configured" as const, destination: held.file }));
      yield* observedBy(id, preparedBy(ready, wanted));
      const written = yield* writeBundle(settings.bundle, bundleOf(wanted.launch, system));
      if (written._tag === "StorageFull") return yield* settle(id, "storage_full", Effect.fail(written));
      if (written._tag === "Failed") return yield* settle(id, "bundle_failed", Effect.fail<CatalogError>({ _tag: "NotSaved" }));
      return yield* settle(id, "extension", Effect.succeed(managed(settings.bundle, "extension", addExtension)));
    });

  const registration: Configurator["registration"] = (client, { chosen, find }) =>
    Effect.gen(function* () {
      const open = [...waiting].find(([, { program, isAway }]) => isAway && readersOf(system, client).some((id) => id === program));
      if (open !== undefined) return { state: "not_answering" as const, waits: open[1].waits, destination: open[0] };
      if (settings.command === undefined) return unknownRegistration;
      const target = yield* targetOf(client, yield* journal.latestReceipt(osUser, readersOf(system, client), alias));
      const contents = yield* contentsIn(target.path);
      if (contents._tag === "Unreadable") return unknownRegistration;
      const decoded = contents._tag === "Absent" ? undefined : decodeDocument(client.format, contents.text);
      if (decoded?._tag === "Invalid") return unknownRegistration;
      const profileFor = (entry: Schema.Json | undefined) => {
        const named = argumentAfter(entry, "--client-profile");
        return isProfile(named) ? find(named) : Effect.succeedNone;
      };
      const entry = decoded?.entry ?? (yield* entryElsewhere(client, (held) => Effect.map(profileFor(held), Option.exists(({ disconnected }) => disconnected !== true))));
      if (entry === undefined) return { state: "absent" as const };
      const named = argumentAfter(entry, "--client-profile");
      if (isOwn(entry)) return isProfile(named) && Option.isSome(yield* find(named)) ? { state: "valid" as const, profile: named } : { state: "changed" as const };
      return decoded?.entry !== undefined && isOutdated(entry) ? { state: "other_installation" as const, profile: chosen, step: argumentsStep(client, yield* intended(client, chosen)) } : { state: "changed" as const };
    }).pipe(
      Effect.timeoutOption(registrationWithin),
      (read) => Effect.andThen(settings.reach.ready, read),
      Effect.map(Option.getOrElse(() => unknownRegistration)),
      Effect.orElseSucceed(() => unknownRegistration),
    );

  const claimed = (planned: Planned, wanted?: UndoWanted): Effect.Effect<string, Refused> =>
    Effect.catchTag(journal.claim(planned), "ClientRegistrationBusy", (busy) =>
      Effect.gen(function* () {
        const held = waiting.get(planned.path);
        if (held === undefined) return yield* Effect.fail(busy);
        if (wanted !== undefined) {
          yield* journal.wantUndone(busy.operation, wanted);
          waiting.set(planned.path, { ...held, waits: "undo" });
        }
        yield* settings.reach.askAgain;
        if (!(yield* settings.reach.answers(planned.path))) return yield* Effect.fail(new Silent({ file: planned.path }));
        const tried = yield* Deferred.make<boolean>();
        yield* settings.later(Effect.flatMap(held.settle(true), (isSettled) => Effect.asVoid(Deferred.succeed(tried, isSettled))));
        const isSettled = yield* Effect.timeoutOption(Deferred.await(tried), settings.vendorWait ?? vendorWait);
        if (Option.isNone(isSettled)) return yield* Effect.fail(busy);
        return !isSettled.value || waiting.has(planned.path) ? yield* Effect.fail(new Silent({ file: planned.path })) : yield* journal.claim(planned);
      }),
    );

  const unanswered = (file: string) => Effect.fail<CatalogError>({ _tag: "ConfigUnreadable" }).pipe(Effect.tapError(() => Effect.logWarning(`no answer from the folder of ${path.basename(file)}`)));

  const orWaiting = <A>(id: string, work: Effect.Effect<A, Refused>, wanted?: UndoWanted, triesLeft = lateTries): Effect.Effect<A, CatalogError> =>
    Effect.catchTag(work, "Silent", ({ file, isUnfinished = false }) =>
      Effect.gen(function* () {
        const operation = yield* openOperation(id);
        if (operation?.kind === "connect" && operation.phase === "intent") yield* journal.finish(id, { phase: "settled", outcome: "silent" });
        else if (operation !== undefined) {
          if (wanted !== undefined) yield* journal.wantUndone(id, wanted);
          yield* waitFor(operation, isUnfinished ? triesLeft - 1 : triesLeft, isUnfinished);
        }
        return yield* isUnfinished ? Effect.fail(uncertain.unreadable) : unanswered(file);
      }),
    );

  const connecting = ({ client, profile, ready = Effect.void }: Parameters<Configurator["connect"]>[0]): Effect.Effect<Connected, Refused> =>
    Effect.gen(function* () {
      const intent = yield* intended(client, profile);
      if (destinationOf(client, system, settings.surroundings) === undefined) return yield* Effect.fail<CatalogError>({ _tag: "ConfigUnreadable" });
      const latest = yield* journal.latestReceipt(osUser, readersOf(system, client), alias);
      const receipt = latest?.state === "applied" ? latest : undefined;
      const wanted = { ...intent, registered: receipt?.fingerprint };
      const target = yield* targetOf(client, latest);
      const planned: Planned = { ...target, kind: "connect", program: client.id, installation, fingerprint: wanted.fingerprint, target: command, receipt: receipt?.id };
      const id = yield* claimed(planned);
      return yield* orWaiting<Connected>(
        id,
        Effect.gen(function* () {
          yield* reached("connect:intent");
          const unreported = yield* observedBy(id, journal.unreported(target));
          if (unreported !== undefined) return yield* settle(id, "reported", Effect.succeed(unresolvedOf(unreported, addStep(client, wanted))));
          const seen = yield* observedBy(id, look(client, target.path));
          if (receipt !== undefined && seen._tag === "File" && seen.fingerprint !== undefined) {
            const registered = seen.fingerprint === receipt.fingerprint;
            if (!registered && (isServed(seen.entry, wanted.launch) || !isOutdated(seen.entry))) return yield* replaced(client, planned, id, seen, wanted, receipt);
            if (registered && isServed(seen.entry, wanted.launch)) return yield* settle(id, "already_registered", Effect.succeed({ state: "already_registered" as const, receipt: receipt.id, destination: target.path, readiness: "unverified" as const, next: client.after }));
          } else {
            if (receipt !== undefined) yield* observedBy(id, journal.retire(receipt.id));
            if (seen._tag === "File" && seen.fingerprint !== undefined && (isServed(seen.entry, wanted.launch) || !isOutdated(seen.entry))) return yield* occupied(client, target.path, id, seen, wanted);
            if (seen._tag === "Absent" && seen.directory && (yield* settings.qualifies(client, "creation", target.path))) return yield* publish(client, planned, id, wanted, ready);
          }
          const vendor = yield* vendorFor(client, target.path);
          const present = seen._tag === "File" && seen.fingerprint !== undefined ? seen : undefined;
          if (present === undefined && hasExtensions(client)) return yield* throughExtension(client, id, wanted, ready);
          if (vendor === undefined || (present !== undefined && (isSwitchedOff(present.entry) || (vendor.writer === "commands" && !isWhole(client, wanted, present))))) return yield* byHand(client, target.path, id, seen, wanted);
          return yield* throughVendor(client, vendor, planned, id, seen, wanted, ready);
        }),
      );
    });

  const connect: Configurator["connect"] = ({ ready = Effect.void, ...request }) =>
    Effect.flatMap(settings.unsupported(request.client), (build): ReturnType<Configurator["connect"]> => {
      if (build !== undefined) return Effect.succeed({ state: "not_supported" as const, build });
      let asked = false;
      const asking = Effect.suspend(() => {
        asked = true;
        return ready;
      });
      return Effect.tap(Effect.catchTag(connecting({ ...request, ready: asking }), "Silent", ({ file }) => unanswered(file)), ({ state }) => (asked || state === "unresolved" ? Effect.void : ready));
    });

  const verifyAside = (client: LocalClient, file: string, id: string, receipt: Receipt): Effect.Effect<Undone, Refused> =>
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

  const remove = (client: LocalClient, file: string, id: string, receipt: Receipt): Effect.Effect<Undone, Refused> =>
    Effect.gen(function* () {
      const moved = yield* moveAside(file, asideOf(file, id));
      yield* reached("undo:moved");
      if (moved._tag === "Gone") {
        yield* journal.finish(id, { phase: "settled", outcome: "absent", receiptState: { id: receipt.id, state: "absent" } });
        return { state: "already_absent", destination: file, receipt: receipt.id };
      }
      if (moved._tag === "StorageFull") return yield* settle(id, "storage_full", Effect.fail(moved));
      if (moved._tag === "Failed") return yield* settle(id, "move_failed", Effect.succeed({ ...managed(file, "shared_file", removeStep(client)), receipt: receipt.id }));
      yield* Effect.ignore(journal.advance(id, "removed", receipt.generation));
      yield* reached("undo:removed");
      return yield* verifyAside(client, file, id, receipt);
    });

  const isEnding = (onlyOn: ReadonlyArray<string> | undefined, entry: Schema.Json | undefined) => onlyOn === undefined || (startsThis(entry) && onlyOn.some((profile) => profile === profileOf(entry)));

  const undoing = ({ client, onlyOn, triesLeft }: Undoing): Effect.Effect<Undone, Refused> =>
    Effect.gen(function* () {
      const latest = yield* journal.latestReceipt(osUser, readersOf(system, client), alias);
      const receipt = latest?.state === "absent" ? undefined : latest;
      const target = yield* targetOf(client, latest);
      const planned: Planned = { ...target, kind: "undo", program: client.id, installation, fingerprint: receipt?.fingerprint ?? "", target: command, receipt: receipt?.id };
      const id = yield* claimed(planned, { onlyOn });
      return yield* orWaiting<Undone>(
        id,
        Effect.gen(function* () {
          yield* reached("undo:intent");
          if (hasExtensions(client) && isEnding(onlyOn, yield* bundledIn(settings.bundle))) yield* dropBundle(settings.bundle);
          const unreported = yield* observedBy(id, journal.unreported(target));
          if (unreported !== undefined) return yield* settle(id, "reported", Effect.succeed(unresolvedOf(unreported, removeStep(client))));
          const seen = yield* observedBy(id, look(client, target.path));
          const owned = receipt === undefined ? {} : { receipt: receipt.id };
          if (seen._tag === "Absent" || seen.fingerprint === undefined) {
            if (receipt?.state === "applied") yield* observedBy(id, journal.retire(receipt.id));
            if (receipt !== undefined && receipt.state === "removed") return yield* settle(id, "removed", Effect.succeed({ state: "removed" as const, ...owned, destination: target.path }));
            return yield* settle(id, "absent", Effect.succeed({ state: "already_absent" as const, destination: target.path, ...owned }));
          }
          const foreign: CatalogError = { _tag: "ClientRegistrationChanged", ...owned };
          const registered = seen.fingerprint === receipt?.fingerprint;
          if (!registered && (triesLeft !== undefined || !isOwn(seen.entry)) && !(receipt === undefined && isWritten(client, seen.entry))) return yield* settle(id, "changed", Effect.fail(foreign));
          if (!isEnding(onlyOn, seen.entry)) return yield* settle(id, "other_profile", Effect.fail(foreign));
          const whole = receipt?.state === "applied" && seen.generation === receipt.generation ? receipt : undefined;
          if (whole !== undefined && (yield* mayWrite(target.path)) && (yield* settings.qualifies(client, "removal", target.path))) return yield* remove(client, target.path, id, whole);
          const reason = whole === undefined ? "shared_file" : "no_qualified_operation";
          const isForVendor = !seen.noted && isBare(client, seen.entry);
          const vendor = isForVendor ? yield* vendorFor(client, target.path) : undefined;
          const unfinished = isForVendor && triesLeft !== undefined && triesLeft > 0 ? Effect.fail(new Silent({ file: target.path, isUnfinished: true })) : Effect.void;
          if (vendor === undefined) yield* unfinished;
          if (vendor === undefined) return yield* settle(id, reason, Effect.succeed({ ...managed(target.path, reason, removeStep(client, seen)), ...owned }));
          yield* observedBy(id, journal.advance(id, "staged", askedVendor));
          yield* reached("undo:asked");
          const { after, changed } = yield* observedBy(id, changedBy(vendor, target.path, seen, [undefined]));
          yield* reached("undo:changed");
          if (after !== undefined && fingerprintIn(after) === undefined) {
            yield* journal.finish(id, removedBy(receipt?.id));
            return { state: "removed", ...owned, destination: target.path, ...affected(changed) };
          }
          if (after !== undefined && fingerprintIn(after) === seen.fingerprint) {
            if (changed.length === 0) yield* unfinished;
            return yield* settle(id, reason, Effect.succeed({ ...managed(target.path, reason, removeStep(client, after)), ...owned, ...affected(changed) }));
          }
          return yield* ended(id, target.path, after, changed, removeStep(client), foreign);
        }),
        { onlyOn },
        triesLeft,
      );
    });

  const undo: Configurator["undo"] = (request) =>
    Effect.gen(function* () {
      const { client } = request;
      const recorded = yield* Effect.option(Effect.flatMap(journal.latestReceipt(osUser, readersOf(system, client), alias), (latest) => targetOf(client, latest)));
      const current = destinationOf(client, system, settings.surroundings);
      const undone = yield* Effect.result(Effect.catchTag(undoing(request), "Silent", ({ file }) => unanswered(file)));
      const moved = current === undefined || Option.isNone(recorded) || (yield* isSameFile(recorded.value.path, current)) ? [] : [current];
      const here = Result.isFailure(undone) ? leftBecause(undone.failure) : undefined;
      if (Result.isFailure(undone) && here === "failed") return yield* Effect.fail(undone.failure);
      const held = yield* elsewhereIn(client, moved);
      const isOurs = ({ entry }: (typeof held)[number]) => startsThis(entry) && isEnding(request.onlyOn, entry);
      const ours = held.filter(isOurs).map(({ file, reason, step }): AlsoThere => ({ destination: file, reason, step }));
      const others = [here, ...held.filter((other) => !isOurs(other)).map(({ entry }) => (entry === undefined ? "unreadable" : "changed"))];
      const left = (["unreadable", "changed"] as const).find((reason) => others.includes(reason));
      const besides = (alsoThere: ReadonlyArray<AlsoThere>) => ({ ...(left === undefined ? {} : { alsoLeft: left }), ...(alsoThere.length === 0 ? {} : { alsoThere }) });
      const success = Result.getOrUndefined(undone);
      if (success !== undefined && success.state !== "removed" && success.state !== "already_absent") return { ...success, step: moved.length === 0 ? success.step : byHandOnly(success.step), ...besides(ours) };
      const [first, ...rest] = ours;
      if (first !== undefined) return { ...managed(first.destination, first.reason, first.step), ...(success?.receipt === undefined ? {} : { receipt: success.receipt }), ...besides(rest) };
      return left === undefined || left === here ? yield* Effect.fromResult(undone) : yield* Effect.fail(uncertain[left]);
    });

  const reconcileVendor = (operation: Operation, client: LocalClient) =>
    Effect.gen(function* () {
      const seen = yield* unlessSilent(look(client, operation.path));
      const fingerprint = seen === undefined ? null : fingerprintIn(seen);
      if (operation.kind === "connect" && fingerprint === operation.fingerprint) return yield* journal.finish(operation.id, connectedBy(operation));
      if (operation.kind === "undo" && fingerprint === undefined) return yield* journal.finish(operation.id, removedBy(operation.receipt));
      yield* journal.finish(operation.id, { phase: "settled", outcome: "interrupted" });
    });

  const reconcileConnect = (operation: Operation, client: LocalClient) =>
    Effect.gen(function* () {
      const { generation } = operation;
      yield* removeFile(stageOf(operation.path, operation.id));
      yield* reached("recover:unstaged");
      const { kind } = yield* lookOrForeign(client, operation.path, operation.fingerprint);
      if (generation === undefined && kind !== "absent") return yield* journal.finish(operation.id, { phase: "settled", outcome: kind });
      const attributable = generation !== undefined && (yield* inodeOf(operation.path)) === identityOf(generation) && kind === "own_fingerprint";
      if (attributable) return yield* journal.finish(operation.id, { phase: "applied", outcome: kind, receipt: { ...operation, generation, state: "applied" } });
      yield* journal.finish(operation.id, { phase: "unresolved", outcome: kind });
    });

  const reconcileUndo = (operation: Operation, client: LocalClient) =>
    Effect.gen(function* () {
      const receipt = operation.receipt === undefined ? undefined : yield* journal.receipt(operation.receipt);
      const moved = (yield* inodeOf(asideOf(operation.path, operation.id))) !== undefined;
      if (receipt !== undefined && moved) return yield* Effect.asVoid(unlessSilent(verifyAside(client, operation.path, operation.id, receipt)));
      if (receipt !== undefined && operation.phase === "removed") return yield* journal.finish(operation.id, { phase: "undone", outcome: "removed", receiptState: { id: receipt.id, state: "removed" } });
      if (undoWantedIn(operation.outcome) !== undefined) return yield* journal.finish(operation.id, { phase: "settled", outcome: "waited" });
      const { kind } = yield* lookOrForeign(client, operation.path, operation.fingerprint);
      yield* journal.finish(operation.id, { phase: "unresolved", outcome: kind });
    });

  const reconcileOne = (operation: Operation, triesLeft = lateTries): Effect.Effect<void, Refused> => {
    const client = localClients.find(({ id }) => id === operation.program);
    if (client === undefined) return journal.finish(operation.id, { phase: "unresolved", outcome: "foreign_entry" });
    const settled = operation.generation === askedVendor ? reconcileVendor(operation, client) : operation.kind === "connect" ? reconcileConnect(operation, client) : reconcileUndo(operation, client);
    const wanted = undoWantedIn(operation.outcome);
    return wanted === undefined ? settled : Effect.andThen(settled, unlessSilent(undoing({ client, ...wanted, triesLeft })));
  };

  const leftOpen = (id: string, defect: unknown) => Effect.logWarning(`client operation ${id} stays open: ${isRefusal(defect) ? "the system refused access to its folder" : traceOf(defect)}`);

  const openOperation = (id: string) => Effect.map(journal.open, (operations) => operations.find((operation) => operation.id === id));

  const settledNow = ({ id, path: file }: Operation, isAsked: boolean, triesLeft: number): Effect.Effect<Attempt> =>
    Effect.gen(function* () {
      const operation = yield* openOperation(id);
      if (operation === undefined) return "settled" as const;
      yield* settings.reach.askAgain;
      const seen = yield* observe(file);
      if (seen._tag === "Unreadable" || (seen._tag === "Absent" && !seen.directory && !isAsked)) return "away" as const;
      yield* reconcileOne(operation, isAsked ? 0 : triesLeft);
      return "settled" as const;
    }).pipe(
      Effect.catch((error) => Effect.as(Effect.logWarning(`client operation ${id} stays open: ${error._tag}`), error._tag === "Silent" ? ("away" as const) : ("failed" as const))),
      Effect.catchDefect((defect) => Effect.as(leftOpen(id, defect), "failed" as const)),
    );

  const settledOnAnswer = (file: string, settle: Effect.Effect<boolean>, isUnfinished: boolean) =>
    Effect.gen(function* () {
      const first = settings.retryAfter ?? retryAfter;
      if (isUnfinished) yield* Effect.sleep(first);
      for (let pause = first; ; pause = Math.min(pause * 2, first * longestRetry)) {
        yield* settings.reach.whenAnswers(file);
        if (yield* settle) return;
        yield* Effect.sleep(pause);
      }
    });

  const waitFor = (operation: Operation, triesLeft = lateTries, isUnfinished = false) =>
    Effect.gen(function* () {
      const { id, program, path: file } = operation;
      const isHeld = () => waiting.get(file)?.operation === id;
      if (isHeld()) return;
      const turn = yield* Semaphore.make(1);
      const settle = (isAsked: boolean) =>
        turn.withPermit(
          Effect.map(settledNow(operation, isAsked, triesLeft), (attempt) => {
            const held = waiting.get(file);
            if (held?.operation === id) {
              if (attempt === "settled") waiting.delete(file);
              else waiting.set(file, { ...held, isAway: attempt === "away" });
            }
            return attempt === "settled";
          }),
        );
      waiting.set(file, { operation: id, program, waits: undoWantedIn(operation.outcome) === undefined ? operation.kind : "undo", isAway: !isUnfinished, settle });
      yield* settings.later(settledOnAnswer(file, settle(false), isUnfinished));
    });

  const reconcile = Effect.flatMap(
    journal.open,
    Effect.forEach(
      (operation) =>
        undoWantedIn(operation.outcome) === undefined
          ? reconcileOne(operation).pipe(
              Effect.catchTag("Silent", () => waitFor(operation)),
              Effect.catchDefect((defect) => (isRefusal(defect) ? leftOpen(operation.id, defect) : Effect.die(defect))),
            )
          : waitFor(operation),
      { concurrency: "unbounded", discard: true },
    ),
  );

  return { profilesIn, formerProfilesIn, registration, connect, undo, reconcile };
};
