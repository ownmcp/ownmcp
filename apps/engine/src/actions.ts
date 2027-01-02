import { splitControls } from "@ownmcp.dev/contracts/controls";
import type { DataDeletion } from "@ownmcp.dev/contracts/account-data";
import type { AccountConnectRequest, AccountConnectState } from "@ownmcp.dev/contracts/connect";
import type { AttemptedBy, SettingAttempt } from "@ownmcp.dev/contracts/device-activity";
import { type CatalogError, isToolResultError, type ToolResultError } from "@ownmcp.dev/contracts/errors";
import type { AccountChange, Principal as GrantPrincipal, Registration } from "@ownmcp.dev/contracts/grant";
import type { RouteShown } from "@ownmcp.dev/contracts/tailscale";
import type { JsonObject, ToolDefinition } from "@ownmcp.dev/core/tool";
import { accountConnect, accountDelete, accountDeleteData, accountDisconnect, accountFiles, accountLabel, accountList, accountOpenFolder, accountPause, accountResume, captureDelete, type ActionName, actions, activityDevice, activityList, activityWrites, attemptCheck, attemptList, attemptShow, catalogCall, catalogList, type ClientProfile, type ClientRegistration, clientAccess, clientConnect, clientDetect, clientGrant, clientGroup, clientList, clientRecording, clientRemove, clientSetup, clientUndo, effectOf, eventRead, feedSnapshot, type Input, integrationActions, integrationList, integrationRefresh, layerRunningWrites, limitSet, limitShow, mcpNameOf, mcpOf, type Output, type RegistrationsUnread, revisionReadOf, schema, scheduleOff, scheduleSet, scheduleShow, settingsExport, settingsImport, settingsSet, settingsShow, statusShow, storageCheck, storageReclaim, storageRenew, storageShow, type Switched, tailscaleRoute, tailscaleShow, toolCall, writeOnItsOwn } from "@ownmcp.dev/actions/registry";
import { Context, DateTime, Duration, Effect, Layer, Option, Result, Schema } from "effect";
import { OpenRpc, type Rpc } from "effect/rpc";
import { type ClosedProfile, defaultProfile } from "@ownmcp.dev/contracts/profile";
import { type Connected, type Disconnected, type LeftReason, type LocalDefinition, localClients, type ManagedReason, type OtherEntry, type Undone } from "@ownmcp.dev/actions/clients";
import { listAttempts, readAttempt } from "@ownmcp.dev/core/attempt";
import { grantDenied, withoutNewWrites } from "@ownmcp.dev/core/grant";
import { accountEffective, connectAccount, deleteAccount, deleteAccountData, disconnectAccount, erasedBefore, labelAccount, openAccountFolder, pauseAccount, resumeAccount, showAccountFiles } from "./account-actions.ts";
import { accountsRead, inventory } from "./accounts.ts";
import { Accounts, type AdmissionServices, PlatformTools, WriteJournal } from "./admission.ts";
import { deleteCaptures } from "./capture-actions.ts";
import { listAccounts, listIntegrations, showIntegrationActions } from "./catalog-actions.ts";
import { showSetup } from "./client-setup.ts";
import { callTool, documentOf, listTools, runTool } from "./catalog-projection.ts";
import { ClientConfigurator, type Configurator, leftBecause, type Named, programFor } from "./clients/configurator.ts";
import { installedClients } from "./clients/detect.ts";
import { type Attempted, CallerFace, DeviceActivity, endedOrFailed, observedOrRefused, type Unknown } from "./device-activity.ts";
import { PlatformDispatcher } from "./dispatch.ts";
import { confirmed, EventAuthority, named } from "./events/authority.ts";
import { readEvents, readSnapshot } from "./events/surface.ts";
import { keyOf } from "./grant-generation.ts";
import { hasSwitch, readingWrites } from "./policy.ts";
import { exportSettings, importSettings } from "./portable-settings.ts";
import { type ActionCaller, actionCaller, desktop, type Ended, type Entries, opensNothing, owner, Principal, Profiles, stdio, tailscale, unknownAssistant } from "./profiles.ts";
import { type RegistrationEntry, Registrations } from "./registrations.ts";
import { RecipeRegistry } from "./registry.ts";
import { listActivity, scheduleOff as turnScheduleOff, setLimit, setSchedule, showLimit, showSchedule } from "./settings-actions.ts";
import { refreshRegistry, showStatus } from "./status.ts";
import { layerSteps } from "./step-actions.ts";
import { checkStorage, reclaimStorage, renewStorage, showStorage } from "./storage-actions.ts";
import { ShellControl } from "./supervised.ts";
import { RouteSwitch } from "./tailscale-route/serve/switch.ts";
import { system } from "./system.ts";
import { type EngineTool, engineTool } from "./tools.ts";
import { listWrites } from "./written.ts";

const describe = (name: string) => {
  const rpc = actions.requests.get(name);
  if (rpc === undefined) return Effect.fail<CatalogError>({ _tag: "InputInvalid", details: [{ origin: "core", text: "No action has this name." }, { origin: "caller", text: name }], paths: ["/action"] });
  return Effect.all({ name: Effect.succeed(rpc._tag), effect: Effect.succeed(effectOf(rpc)), input: documentOf(rpc.payloadSchema), output: documentOf(rpc.successSchema) });
};

const configured = <A>(use: (configurator: Configurator) => Effect.Effect<A, CatalogError, Principal>) =>
  Effect.gen(function* () {
    const principal = yield* Principal;
    if (principal._tag !== "Owner") return yield* Effect.fail(grantDenied);
    return yield* use(yield* yield* ClientConfigurator);
  });

const ofOwner = <A, R>(answer: Effect.Effect<A, CatalogError, R>) => Principal.use((caller) => (caller._tag === "Owner" ? answer : Effect.fail(grantDenied)));

const definitionOf = (client: string) => {
  const definition = localClients.find(({ id }) => id === client);
  return definition === undefined
    ? Effect.fail<CatalogError>({ _tag: "InputInvalid", details: [{ origin: "core", text: "No assistant program with local setup has this id." }, { origin: "caller", text: client }], paths: ["/client"] })
    : Effect.succeed(definition);
};

const programOf = (client: LocalDefinition["id"]) => {
  const definition = localClients.find(({ id }) => id === client);
  return definition === undefined ? client : programFor(system, definition);
};

const entriesIn = (profilesOf: (client: LocalDefinition) => Effect.Effect<Named, CatalogError>) =>
  Effect.map(
    Effect.forEach(
      localClients.filter(({ id }) => programOf(id) === id),
      (definition) => Effect.map(profilesOf(definition), (found) => [definition.id, found] as const),
      { concurrency: "unbounded" },
    ),
    (read) => ({
      entries: Object.fromEntries(read.map(([program, { named }]) => [program, named])) satisfies Entries,
      unread: read.flatMap(([program, { unread }]) => (unread ? [program] : [])),
    }),
  );

const nameOf = (program: string) => localClients.find(({ id }) => id === program)?.name ?? program;

const namesOf = (programs: ReadonlyArray<string>) => programs.map((program) => `${nameOf(program)} (${program})`).join(" and ");

const askedFirst = (text: string, asked: { readonly profile: ClosedProfile } | { readonly alsoEnds: ReadonlyArray<string> }): CatalogError => ({ _tag: "InputInvalid", details: [{ origin: "core", text }], paths: ["/others"], ...asked });

const sharedWith = (others: ReadonlyArray<string>) => askedFirst(`The same profile also belongs to ${namesOf(others)}, which would be disconnected too. Nothing was changed. Set others to true to disconnect all of them.`, { alsoEnds: others });

const returningTo = (profile: ClosedProfile) => {
  const { returning, unread } = profile;
  const unsure = unread.length === 0 ? [] : [`OwnMCP cannot read the settings of ${namesOf(unread)}. If ${unread.map(nameOf).join(" or ")} still uses this profile, it gets its access back too.`];
  return returning.length === 0
    ? askedFirst(`This profile is disconnected, and ${unsure.join("")} Nothing was changed. Set others to true to connect anyway, or choose another profile.`, { profile })
    : askedFirst([`This profile is disconnected, and it also belongs to ${namesOf(returning)}, which would get its access back too.`, ...unsure, "Nothing was changed. Set others to true to connect all of them, or choose another profile."].join(" "), { profile });
};

const hintedFor = Duration.days(30);

const usedByHand = (profiles: ReadonlyArray<ClientProfile>, ended: ReadonlyArray<string>, now: DateTime.Utc) => {
  const names = profiles.flatMap(({ id, label }) => (ended.includes(id) && label !== undefined ? [label] : []));
  return profiles.some(
    ({ id, label, usedAt, disconnected }) => id === defaultProfile && disconnected !== true && label !== undefined && names.includes(label) && usedAt !== undefined && DateTime.isGreaterThan(DateTime.addDuration(usedAt, hintedFor), now),
  );
};

const attemptedBy = Principal.use((principal): Effect.Effect<AttemptedBy> => {
  switch (principal._tag) {
    case "Owner":
      return Effect.map(CallerFace, (face) => ({ kind: "owner", face }));
    case "Profile":
      return Effect.succeed({ kind: "assistant", profile: principal.profile });
    case "Registration":
      return Effect.succeed({ kind: "registration", issuer: principal.issuer, clientId: principal.clientId });
  }
});

const recorded = <A, R, O>(change: Effect.Effect<A, CatalogError, R>, outcomeOf: (result: Result.Result<A, CatalogError>) => O, attempted: (outcome: O | Unknown) => Attempted) =>
  Effect.gen(function* () {
    const activity = yield* DeviceActivity;
    return yield* activity.recorded(yield* attemptedBy, change, outcomeOf, attempted);
  });

const managedOf = ({ state, reason }: Extract<Connected | Disconnected, { readonly state: "client_managed" }>) => ({ kind: "returned" as const, state, reason });

const distinct = (ids: ReadonlyArray<string>) => new Set(ids).size;

type Left = Undone | Extract<Disconnected, { readonly state: "entry_left" }>;

const entryObserved = { absent: "unsure", unreadable: "unsure", own_fingerprint: "left", foreign_entry: "changed" } satisfies { readonly [observed in Extract<Undone, { readonly state: "unresolved" }>["observed"]]: OtherEntry["entry"] };

const entryBecause = { changed: "changed", unreadable: "unsure", failed: "unsure" } satisfies { readonly [reason in LeftReason]: OtherEntry["entry"] };

const entryAfter = (left: Left): OtherEntry["entry"] => {
  if (left.state === "entry_left") return entryBecause[left.reason];
  switch (left.state) {
    case "removed":
    case "already_absent":
      return "gone";
    case "client_managed":
      return managedAs(left.reason);
    case "unresolved":
      return entryObserved[left.observed];
  }
};

const managedAs = (reason: ManagedReason): OtherEntry["entry"] => (reason === "extension" ? "extension" : "left");

const entriesAfter = (client: string, left: Left): ReadonlyArray<OtherEntry> => {
  const { alsoLeft, alsoThere = [] } = left.state === "client_managed" || left.state === "unresolved" ? left : {};
  return [
    {
      client,
      entry: entryAfter(left),
      ...("destination" in left ? { destination: left.destination } : {}),
      ...("changed" in left && left.changed !== undefined ? { changed: left.changed } : {}),
    },
    ...alsoThere.map(({ destination, reason }) => ({ client, entry: managedAs(reason), destination })),
    ...(alsoLeft === undefined ? [] : [{ client, entry: entryBecause[alsoLeft] }]),
  ];
};

const removalFrom = (client: string, onlyOn?: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const definition = yield* definitionOf(client);
    return yield* configured(({ undo }) => undo({ client: definition, ...(onlyOn === undefined ? {} : { onlyOn }) }));
  }).pipe(Effect.catch((error) => Effect.succeed({ state: "entry_left" as const, reason: leftBecause(error) })));

const union = (...names: ReadonlyArray<ReadonlyArray<string>>) => [...new Set(names.flat())];

const profileGroup = (id: string, given: boolean) =>
  Effect.gen(function* () {
    const profiles = yield* Profiles;
    const profile = yield* profiles.find(id);
    if (Option.isNone(profile)) {
      return yield* Effect.fail<CatalogError>({ _tag: "InputInvalid", details: [{ origin: "core", text: "No client profile has this name on this device." }, { origin: "caller", text: id }], paths: given ? ["/effectiveFor/profile"] : [] });
    }
    return profile.value.desktopControl;
  });

const ownGroupOnly: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "An MCP client reads the group of its own profile only." }], paths: ["/effectiveFor/profile"] };

const groupOf = (caller: ActionCaller, selected: string | undefined): Effect.Effect<boolean, CatalogError> => {
  switch (caller._tag) {
    case "Owner":
      return profileGroup(selected ?? defaultProfile, selected !== undefined);
    case "Profile":
      return selected === undefined || selected === caller.profile ? profileGroup(caller.profile, false) : Effect.fail(ownGroupOnly);
    case "Registration":
      return selected === undefined ? hasSwitch(caller, "desktopControl") : Effect.fail(ownGroupOnly);
  }
};

const groupEffective = (selected: string | undefined) =>
  Effect.map(
    Effect.flatMap(Principal, (caller) => groupOf(caller, selected)),
    (isOn) => (isOn ? { state: "available" as const } : { state: "blocked" as const, source: "group_off" as const }),
  );

const unknownAt = (principal: GrantPrincipal): string => {
  switch (principal.entry) {
    case "stdio":
      return "/principal/profile";
    case "desktop":
    case "tailscale":
      return "/principal";
  }
};

const turned = (name: Switched) => endedOrFailed((switches: { readonly [S in Switched]: boolean }) => ({ kind: "observed" as const, value: switches[name] }));

const registrationOf = ({ issuer, clientId }: Registration): Registration => ({ issuer, clientId });

const connectionEnded = ({ id, usedAt, disconnected }: ClientProfile, { cutAt }: EventAuthority) => {
  const connectionEndedAt = cutAt(stdio(id));
  if (disconnected === true || connectionEndedAt === undefined) return {};
  return usedAt !== undefined && DateTime.isGreaterThan(usedAt, connectionEndedAt) ? {} : { connectionEndedAt };
};

const registrationShown = ({ registration, name, registeredAt, signedInAt, usedAt, answeredAt, endsAt, desktopControl, recording, fenced }: RegistrationEntry): ClientRegistration => ({
  ...registration,
  name,
  registeredAt: DateTime.makeUnsafe(registeredAt),
  ...(signedInAt === undefined ? {} : { signedInAt: DateTime.makeUnsafe(signedInAt) }),
  ...(usedAt === undefined ? {} : { usedAt: DateTime.makeUnsafe(usedAt) }),
  ...(answeredAt === undefined ? {} : { answeredAt: DateTime.makeUnsafe(answeredAt) }),
  ...(endsAt === undefined ? {} : { endsAt: DateTime.makeUnsafe(endsAt) }),
  desktopControl,
  recording,
  ...(fenced ? { disconnected: true as const } : {}),
});

const unreadBecause = (error: CatalogError): RegistrationsUnread => {
  if (error._tag === "StoreLocked" && error.keyringLocked === true) return "locked";
  return error._tag === "StoreMissing" || (error._tag === "StoreRefused" && error.reason !== "newer_version") ? "lost" : "unknown";
};

const registrationsRead = (readBy: (entries: ReadonlyArray<RegistrationEntry>) => ReadonlyArray<RegistrationEntry>) =>
  Effect.flatMap(Registrations, ({ all }) => Effect.match(all, { onFailure: (error) => ({ registrationsUnread: unreadBecause(error) }), onSuccess: (entries) => ({ registrations: readBy(entries).map(registrationShown) }) }));

const ownAmong = ({ clientId }: Registration) => (entries: ReadonlyArray<RegistrationEntry>) => entries.flatMap((entry) => (entry.registration.clientId === clientId ? [{ ...entry, answeredAt: undefined }] : []));

const pointedAt = (path: string) => (error: CatalogError): CatalogError => (error._tag === "InputInvalid" ? { paths: [path], ...error } : error);

const registeredAs = (clientId: string) =>
  Effect.gen(function* () {
    const entry = (yield* (yield* Registrations).all).find(({ registration }) => registration.clientId === clientId);
    return entry === undefined ? yield* Effect.fail(pointedAt("/registration")(unknownAssistant)) : entry;
  });

const noSetting: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "Give autostart, updates or both." }] };

const oneTarget: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "Give either id for a client profile or registration for an assistant on the private network." }], paths: ["/registration"] };

const switchActions = { desktopControl: "client group", recording: "client recording" } as const satisfies { readonly [S in Switched]: ActionName };

const profileTurned = (id: string, name: Switched, wanted: boolean) =>
  recorded(
    Effect.flatMap(Profiles, (profiles) => Effect.mapError(profiles.turn(id, name, wanted), pointedAt("/id"))),
    turned(name),
    (outcome) => ({ action: switchActions[name], target: id, wanted, outcome }),
  );

const registrationTurned = (clientId: string, name: Switched, wanted: boolean) =>
  recorded(
    Effect.gen(function* () {
      const { registration } = yield* registeredAs(clientId);
      const { setDesktopControl, setRecording } = yield* Registrations;
      return registrationShown(yield* Effect.mapError((name === "recording" ? setRecording : setDesktopControl)(registration, wanted), pointedAt("/registration")));
    }),
    turned(name),
    (outcome) => ({ action: switchActions[name], target: clientId, registration: true, wanted, outcome }),
  );

const clientTurned = (name: Switched, { id, registration }: { readonly id?: string; readonly registration?: string }, wanted: boolean): Effect.Effect<ClientProfile | ClientRegistration, CatalogError, Principal> => {
  if (id !== undefined && registration === undefined) return profileTurned(id, name, wanted);
  return registration !== undefined && id === undefined ? registrationTurned(registration, name, wanted) : Effect.fail(oneTarget);
};

const changedAccount = endedOrFailed(({ state }: AccountChange) => ({ kind: "returned" as const, state }));

const deletionEnded = endedOrFailed(({ state, classes }: DataDeletion) => ({ kind: "returned" as const, state, held: classes.flatMap(({ name, result }) => (result === "held" ? [name] : [])) }));

const attemptedOn = ({ account, integration, attempt }: AccountConnectRequest) => {
  if (account !== undefined) return { account };
  return integration === undefined ? { attempt } : { integration };
};

const isOwn = (caller: ActionCaller, principal: GrantPrincipal) => {
  switch (caller._tag) {
    case "Owner":
      return true;
    case "Profile":
      return keyOf(principal) === keyOf(stdio(caller.profile));
    case "Registration":
      return keyOf(principal) === keyOf(tailscale(caller));
  }
};

const fenced = <A extends object, R>(change: Effect.Effect<A, CatalogError, R>) =>
  Effect.gen(function* () {
    const { answer, unconfirmed } = yield* confirmed(change);
    const caller = yield* Principal;
    return named(answer, unconfirmed.filter((principal) => isOwn(caller, principal)));
  });

type Handlers = { readonly [A in ActionName]: (input: Input<A>) => Effect.Effect<Output<A>, CatalogError, AdmissionServices | Principal> };

const handlers = {
  schema: ({ action }) =>
    action === undefined
      ? Principal.useSync((caller) => ({ names: [...actions.requests.values()].flatMap((rpc) => (caller._tag === "Owner" || mcpOf(rpc) !== "none" ? [rpc._tag] : [])) }))
      : describe(action),
  "status show": showStatus,
  "settings show": ({ effectiveFor }) =>
    Effect.gen(function* () {
      const shell = yield* ShellControl;
      const settings = yield* Effect.all({ autostart: shell.autostart, updates: shell.updates });
      if (effectiveFor === undefined) return settings;
      return { ...settings, effective: yield* effectiveFor._tag === "group" ? groupEffective(effectiveFor.profile) : accountEffective(effectiveFor.account) };
    }),
  "settings set": (wanted) =>
    Effect.gen(function* () {
      if (wanted.autostart === undefined && wanted.updates === undefined) return yield* Effect.fail(noSetting);
      const shell = yield* ShellControl;
      const changed = (target: SettingAttempt["target"], enabled: boolean, set: ShellControl["setAutostart"]) =>
        shell.present ? recorded(set(enabled), observedOrRefused, (outcome) => ({ action: "settings set", target, wanted: enabled, outcome })) : set(enabled);
      const settings = { autostart: wanted.autostart ?? (yield* shell.autostart), updates: wanted.updates ?? (yield* shell.updates) };
      if (wanted.autostart !== undefined) settings.autostart = yield* changed("autostart", wanted.autostart, shell.setAutostart);
      if (wanted.updates !== undefined) settings.updates = yield* changed("updates", wanted.updates, shell.setUpdates);
      if (wanted.updates !== undefined && settings.updates) yield* (yield* RecipeRegistry).turnedOn;
      return settings;
    }),
  "client list": ({ profilesOnly = false }) =>
    Effect.gen(function* () {
      const profiles = yield* Profiles;
      const caller = yield* Principal;
      const registered = (readBy: Parameters<typeof registrationsRead>[0]) => (profilesOnly ? Effect.succeed({}) : registrationsRead(readBy));
      switch (caller._tag) {
        case "Registration":
          return { profiles: [], ...(yield* registered(ownAmong(caller))) };
        case "Profile":
          return { profiles: Option.toArray(yield* profiles.find(caller.profile)).map(({ answeredAt: _answeredAt, ...profile }) => profile), registrations: [] };
        case "Owner": {
          const programsOf = yield* profiles.programsOf;
          const authority = yield* EventAuthority;
          return {
            profiles: (yield* profiles.all).map((profile) => {
              const programs = programsOf(profile.id);
              return { ...profile, ...connectionEnded(profile, authority), ...(programs.length === 0 ? {} : { programs }) };
            }),
            ...(yield* registered((entries) => entries)),
          };
        }
      }
    }),
  "client group": ({ desktopControl, ...client }) => clientTurned("desktopControl", client, desktopControl),
  "client recording": ({ recording, ...client }) => clientTurned("recording", client, recording),
  "client access": ({ principal }) =>
    Effect.gen(function* () {
      const access = principal.entry === "tailscale" ? (yield* Registrations).access(registrationOf(principal)) : (yield* Profiles).access(principal);
      const held = yield* Effect.mapError(access, pointedAt(unknownAt(principal)));
      return held.grant.newTools === "off" ? { ...held, grant: withoutNewWrites(held.grant, (yield* inventory).tools) } : held;
    }),
  "client grant": (request) =>
    recorded(
      Effect.gen(function* () {
        const { principal } = request.grant;
        const current = Effect.provideContext(inventory, yield* Effect.context<Accounts | PlatformTools>());
        const saved = principal.entry === "tailscale" ? (yield* Registrations).save(registrationOf(principal), request, current) : (yield* Profiles).save(request, current);
        return yield* fenced(Effect.mapError(saved, pointedAt(`/grant${unknownAt(principal)}`)));
      }),
      endedOrFailed(() => ({ kind: "saved" as const })),
      (outcome) => ({ action: "client grant", target: request.grant.principal, outcome }),
    ),
  "client remove": ({ registration }) =>
    Effect.gen(function* () {
      const caller = yield* Principal;
      const found = yield* Effect.result(caller._tag === "Owner" ? registeredAs(registration) : Effect.fail(grantDenied));
      const target = { clientId: registration, ...(Result.isSuccess(found) ? { name: found.success.name } : {}) };
      return yield* recorded(
        Effect.gen(function* () {
          const held = yield* Effect.fromResult(found);
          const { remove } = yield* Registrations;
          return yield* fenced(Effect.map(Effect.mapError(remove(held.registration), pointedAt("/registration")), registrationShown));
        }),
        endedOrFailed(() => ({ kind: "removed" as const })),
        (outcome) => ({ action: "client remove", target, outcome }),
      );
    }),
  "client detect": () => Principal.use((caller) => (caller._tag === "Owner" ? installedClients : Effect.fail(grantDenied))),
  "client setup": () => Principal.use((caller) => (caller._tag === "Owner" ? showSetup : Effect.fail(grantDenied))),
  "client connect": ({ client, profile, others = false }) =>
    Effect.gen(function* () {
      const { chosenFor, trying } = yield* Profiles;
      const id = profile ?? (yield* chosenFor(programOf(client)));
      const trial = yield* trying(id, programOf(client));
      return yield* recorded(
        configured((configurator) =>
          Effect.gen(function* () {
            const definition = yield* definitionOf(client);
            const profiles = yield* Profiles;
            const program = programOf(client);
            const connecting = (ready: Effect.Effect<void, CatalogError>) =>
              Effect.gen(function* () {
                const present = yield* entriesIn(configurator.profilesIn);
                const { returning, unread } = yield* profiles.returningWith(id, program, present.entries, present.unread);
                if (!others && Option.exists(yield* profiles.find(id), ({ disconnected }) => disconnected === true)) {
                  const former = yield* entriesIn(configurator.formerProfilesIn);
                  const earlier = yield* profiles.returningWith(id, program, former.entries, former.unread);
                  const back = union(returning, earlier.returning);
                  const unsure = union(unread, earlier.unread).filter((other) => !back.includes(other));
                  if (back.length + unsure.length > 0) return yield* Effect.fail(returningTo({ id, returning: back, unread: unsure }));
                }
                const result = yield* configurator.connect({ client: definition, profile: id, ready });
                if (result.state === "unresolved" || result.state === "not_supported") return result;
                return {
                  ...result,
                  ...(id === program ? {} : { profile: id }),
                  ...(returning.length === 0 ? {} : { alsoConnected: returning }),
                  ...(opensNothing(yield* profiles.grant(stdio(id))) ? { withoutAccess: id } : {}),
                };
              });
            return yield* fenced(trial(connecting, ({ state }) => state !== "unresolved" && state !== "not_supported"));
          }),
        ),
        endedOrFailed((result) => (result.state === "client_managed" ? managedOf(result) : { kind: "returned" as const, state: result.state })),
        (outcome) => ({ action: "client connect", target: client, profile: id, outcome }),
      );
    }),
  "client undo": ({ client, others = false }) =>
    recorded(
      fenced(Effect.gen(function* () {
        yield* definitionOf(client);
        const program = programOf(client);
        const { entries } = yield* Effect.catch(configured(({ profilesIn }) => entriesIn(profilesIn)), (error) => (error._tag === "GrantDenied" ? Effect.fail(error) : Effect.succeed({ entries: {}, unread: [] })));
        const profiles = yield* Profiles;
        const removing = (ending: Ended) =>
          Effect.gen(function* () {
            const undone = yield* removalFrom(client);
            const others = (yield* Effect.forEach(ending.others, (other) => Effect.map(removalFrom(other, ending.profiles), (left) => entriesAfter(other, left)))).flat();
            yield* profiles.givenUp(others.flatMap((other) => (other.entry === "gone" ? [other.client] : [])), ending.profiles);
            return { undone, others };
          });
        const { ended, left: { undone, others: otherEntries } } = yield* Effect.catchTag(profiles.disconnect({ program, entries, withOthers: others }, removing), "ProfileShared", (shared) => Effect.fail(sharedWith(shared.others)));
        return {
          ...undone,
          ...(ended.others.length === 0 ? {} : { alsoDisconnected: ended.others, otherEntries: ended.others.flatMap((other): ReadonlyArray<OtherEntry> => (otherEntries.some(({ client: id }) => id === other) ? otherEntries.filter(({ client: id }) => id === other) : [{ client: other, entry: "unsure" }])) }),
          ...(ended.stray === undefined ? {} : { closedProfile: ended.stray }),
          ...(usedByHand(yield* profiles.all, [yield* profiles.chosenFor(program), ...ended.profiles], yield* DateTime.now) ? { maybeByHand: defaultProfile } : {}),
        };
      })),
      endedOrFailed((result) => (result.state === "client_managed" ? managedOf(result) : { kind: "returned" as const, state: result.state })),
      (outcome) => ({ action: "client undo", target: client, outcome }),
    ),
  "account list": () => listAccounts,
  "account pause": ({ account }) => recorded(fenced(pauseAccount(account)), changedAccount, (outcome) => ({ action: "account pause", target: account, outcome })),
  "account resume": ({ account }) => recorded(resumeAccount(account), changedAccount, (outcome) => ({ action: "account resume", target: account, outcome })),
  "account disconnect": ({ account }) => recorded(fenced(disconnectAccount(account)), changedAccount, (outcome) => ({ action: "account disconnect", target: account, outcome })),
  "account label": ({ account, label }) => recorded(labelAccount(account, label), changedAccount, (outcome) => ({ action: "account label", target: account, outcome })),
  "account connect": (request) => {
    if (request.form === "follow" || request.form === "present") return connectAccount(request);
    return recorded(connectAccount(request), endedOrFailed(({ state }: AccountConnectState) => ({ kind: "returned" as const, state })), (outcome) => ({ action: "account connect", target: attemptedOn(request), outcome }));
  },
  "account delete-data": (request) =>
    recorded(
      deleteAccountData(request),
      deletionEnded,
      (outcome) => ({ action: "account delete-data", target: request.account, asked: request.classes, outcome }),
    ),
  "account files": ({ account }) => showAccountFiles(account),
  "account open-folder": ({ account }) => openAccountFolder(account),
  "account delete": (request) =>
    Effect.gen(function* () {
      const { account, files } = request;
      return (yield* erasedBefore(account)) ?? (yield* recorded(deleteAccount(request), deletionEnded, (outcome) => ({ action: "account delete", target: account, files, outcome })));
    }),
  "capture delete": (request) =>
    request.account === undefined && request.site === undefined
      ? deleteCaptures(request)
      : recorded(
          deleteCaptures(request),
          endedOrFailed(({ deletion }) => ({ kind: "returned" as const, state: deletion?.result ?? "erased" })),
          (outcome) => ({ action: "capture delete", target: request.account ?? null, outcome }),
        ),
  "integration list": () => listIntegrations,
  "integration refresh": () => refreshRegistry,
  "integration actions": showIntegrationActions,
  "attempt show": (request) =>
    Effect.gen(function* () {
      yield* accountsRead;
      const journal = yield* WriteJournal;
      return yield* readingWrites(yield* Principal, (fenced) => readAttempt(fenced, request, journal));
    }),
  "attempt list": ({ tool, account, limit }) =>
    Effect.gen(function* () {
      yield* accountsRead;
      const journal = yield* WriteJournal;
      return yield* readingWrites(yield* Principal, (fenced) => listAttempts(fenced, { tool, account, limit: limit ?? 20 }, journal));
    }),
  "attempt check": (request) =>
    Effect.gen(function* () {
      yield* accountsRead;
      const journal = yield* WriteJournal;
      const caller = yield* Principal;
      const shown = readingWrites(caller, (fenced) => readAttempt(fenced, request, journal));
      const before = yield* shown;
      if (before.state !== "maybe_committed") return before;
      yield* (yield* PlatformDispatcher).check(request, before.principal.entry === "desktop" ? desktop : caller);
      return yield* shown;
    }),
  "tool call": (request) => Principal.use((caller) => runTool(caller, request)),
  "catalog list": () => listTools(desktop),
  "catalog call": (request) => callTool(desktop, request),
  "schedule show": showSchedule,
  "schedule set": setSchedule,
  "schedule off": turnScheduleOff,
  "limit show": showLimit,
  "limit set": setLimit,
  "settings export": () => exportSettings,
  "settings import": importSettings,
  "activity list": listActivity,
  "activity device": () =>
    Effect.gen(function* () {
      const principal = yield* Principal;
      if (principal._tag !== "Owner") return yield* Effect.fail(grantDenied);
      const activity = yield* DeviceActivity;
      return { attempts: yield* activity.attempts, ...(yield* (yield* Registrations).named) };
    }),
  "activity writes": listWrites,
  "storage show": () => showStorage,
  "storage check": () => checkStorage,
  "storage reclaim": (request) =>
    recorded(
      reclaimStorage(request),
      endedOrFailed(({ completed, remaining, skipped }) => ({ kind: "returned" as const, completed: distinct(completed), remaining: distinct(remaining), skipped: distinct(skipped.map(({ id }) => id)) })),
      (outcome) => ({ action: "storage reclaim", target: null, asked: distinct(request.selections), outcome }),
    ),
  "storage renew": (request) => {
    const { store } = request;
    return store === undefined ? renewStorage(request) : recorded(renewStorage(request), endedOrFailed(() => ({ kind: "renewed" as const })), (outcome) => ({ action: "storage renew", target: store, outcome }));
  },
  "tailscale show": () => ofOwner(Effect.flatMap(RouteSwitch, ({ shown }) => shown)),
  "tailscale route": ({ on }) =>
    recorded(
      ofOwner(Effect.flatMap(RouteSwitch, ({ turn }) => turn(on))),
      endedOrFailed(({ state }: RouteShown) => ({ kind: "returned" as const, state })),
      (outcome) => ({ action: "tailscale route", target: "private_network", wanted: on, outcome }),
    ),
  "event read": readEvents,
  "feed snapshot": readSnapshot,
} satisfies Handlers;

export const layerActionsFor = (caller: ActionCaller) => Layer.mergeAll(actions.toLayer(actions.of(handlers)), layerSteps, layerRunningWrites).pipe(Layer.provide(Layer.succeed(Principal)(caller)));

export const layerActions = layerActionsFor(owner);

const asToolError = (error: CatalogError): Effect.Effect<never, ToolResultError> =>
  isToolResultError(error) ? Effect.fail(error) : Effect.die(new Error(`${error._tag} is no result of a tool.`));

const describedBy = (rpc: Rpc.Any) => Option.getOrElse(Context.getOption(rpc.annotations, OpenRpc.Description), () => rpc._tag);

const read = { readOnlyHint: true } as const;

const write = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;

type Codec = Schema.Codec<unknown, JsonObject>;

export const toolOf = <I extends Codec, O extends Codec>(rpc: Rpc.Any & { readonly payloadSchema: I; readonly successSchema: O }, handler: (input: I["Type"]) => Effect.Effect<O["Type"], CatalogError, Principal>) => {
  const revisionRead = revisionReadOf(rpc);
  const shared = { name: mcpNameOf(rpc), description: describedBy(rpc), input: rpc.payloadSchema, output: rpc.successSchema, ...(revisionRead === undefined ? {} : { revisionRead }) };
  const run = (input: I["Type"]) => Effect.catch(Effect.andThen(actionCaller, handler(input)), asToolError);
  const tool = effectOf(rpc) === "read" ? engineTool({ ...shared, annotations: read }, run) : engineTool({ ...shared, annotations: write }, (input) => writeOnItsOwn(run(input)));
  const exposure = mcpOf(rpc);
  return exposure === "desktopControl" || exposure === "recording" ? { ...tool, switchedBy: exposure } : tool;
};

const selectorRefused: CatalogError = { _tag: "InputInvalid", details: [{ origin: "core", text: "account names one account as a string." }], paths: ["/account"] };

export const platformToolOf = Effect.fnUntraced(function* (definition: ToolDefinition) {
  const { call } = yield* PlatformDispatcher;
  const run = (input: Schema.Json) =>
    Effect.gen(function* () {
      const split = splitControls(input);
      if (Result.isFailure(split)) return yield* Effect.fail(split.failure);
      const { account, ...content } = split.success.content;
      if (account !== undefined && typeof account !== "string") return yield* Effect.fail(selectorRefused);
      const sent = call({ tool: definition.name, ...(account === undefined ? {} : { account }), input: content, controls: split.success.controls }, yield* actionCaller);
      return yield* definition.annotations.readOnlyHint ? sent : writeOnItsOwn(sent);
    }).pipe(Effect.catch(asToolError));
  const tool: EngineTool = { definition, provider: true, run };
  return tool;
});

export const statusTool = toolOf(statusShow, handlers["status show"]);

const toolsOf = (services: Context.Context<AdmissionServices>): { readonly [A in ActionName]: EngineTool } => ({
  schema: toolOf(schema, handlers.schema),
  "status show": statusTool,
  "settings show": toolOf(settingsShow, handlers["settings show"]),
  "settings set": toolOf(settingsSet, handlers["settings set"]),
  "client list": toolOf(clientList, handlers["client list"]),
  "client group": toolOf(clientGroup, handlers["client group"]),
  "client recording": toolOf(clientRecording, handlers["client recording"]),
  "client access": toolOf(clientAccess, (request) => Effect.provideContext(handlers["client access"](request), services)),
  "client grant": toolOf(clientGrant, (request) => Effect.provideContext(handlers["client grant"](request), services)),
  "client remove": toolOf(clientRemove, handlers["client remove"]),
  "client detect": toolOf(clientDetect, handlers["client detect"]),
  "client setup": toolOf(clientSetup, handlers["client setup"]),
  "client connect": toolOf(clientConnect, (request) => Effect.provideContext(handlers["client connect"](request), services)),
  "client undo": toolOf(clientUndo, handlers["client undo"]),
  "account list": toolOf(accountList, handlers["account list"]),
  "account pause": toolOf(accountPause, handlers["account pause"]),
  "account resume": toolOf(accountResume, handlers["account resume"]),
  "account disconnect": toolOf(accountDisconnect, handlers["account disconnect"]),
  "account label": toolOf(accountLabel, handlers["account label"]),
  "account connect": toolOf(accountConnect, handlers["account connect"]),
  "account delete-data": toolOf(accountDeleteData, handlers["account delete-data"]),
  "account files": toolOf(accountFiles, handlers["account files"]),
  "account open-folder": toolOf(accountOpenFolder, handlers["account open-folder"]),
  "account delete": toolOf(accountDelete, handlers["account delete"]),
  "capture delete": toolOf(captureDelete, handlers["capture delete"]),
  "integration list": toolOf(integrationList, handlers["integration list"]),
  "integration refresh": toolOf(integrationRefresh, handlers["integration refresh"]),
  "integration actions": toolOf(integrationActions, handlers["integration actions"]),
  "attempt show": toolOf(attemptShow, (request) => Effect.provideContext(handlers["attempt show"](request), services)),
  "attempt list": toolOf(attemptList, (request) => Effect.provideContext(handlers["attempt list"](request), services)),
  "attempt check": toolOf(attemptCheck, (request) => Effect.provideContext(handlers["attempt check"](request), services)),
  "tool call": toolOf(toolCall, handlers["tool call"]),
  "catalog list": toolOf(catalogList, () => Effect.provideContext(handlers["catalog list"](), services)),
  "catalog call": toolOf(catalogCall, (request) => Effect.provideContext(handlers["catalog call"](request), services)),
  "schedule show": toolOf(scheduleShow, (request) => Effect.provideContext(handlers["schedule show"](request), services)),
  "schedule set": toolOf(scheduleSet, (request) => Effect.provideContext(handlers["schedule set"](request), services)),
  "schedule off": toolOf(scheduleOff, (request) => Effect.provideContext(handlers["schedule off"](request), services)),
  "limit show": toolOf(limitShow, (request) => Effect.provideContext(handlers["limit show"](request), services)),
  "limit set": toolOf(limitSet, (request) => Effect.provideContext(handlers["limit set"](request), services)),
  "settings export": toolOf(settingsExport, () => Effect.provideContext(handlers["settings export"](), services)),
  "settings import": toolOf(settingsImport, (request) => Effect.provideContext(handlers["settings import"](request), services)),
  "activity list": toolOf(activityList, (request) => Effect.provideContext(handlers["activity list"](request), services)),
  "activity device": toolOf(activityDevice, handlers["activity device"]),
  "activity writes": toolOf(activityWrites, (request) => Effect.provideContext(handlers["activity writes"](request), services)),
  "storage show": toolOf(storageShow, () => Effect.provideContext(handlers["storage show"](), services)),
  "storage check": toolOf(storageCheck, handlers["storage check"]),
  "storage reclaim": toolOf(storageReclaim, (request) => Effect.provideContext(handlers["storage reclaim"](request), services)),
  "storage renew": toolOf(storageRenew, handlers["storage renew"]),
  "tailscale show": toolOf(tailscaleShow, handlers["tailscale show"]),
  "tailscale route": toolOf(tailscaleRoute, handlers["tailscale route"]),
  "event read": toolOf(eventRead, handlers["event read"]),
  "feed snapshot": toolOf(feedSnapshot, handlers["feed snapshot"]),
});

export const actionTools = Effect.map(Effect.context<AdmissionServices>(), (services) => {
  const tools = toolsOf(services);
  return [...actions.requests.values()].flatMap((rpc) => (mcpOf(rpc) === "none" ? [] : [tools[rpc._tag]]));
});
