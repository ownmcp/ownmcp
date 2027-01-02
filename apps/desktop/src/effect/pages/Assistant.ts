import { ConnectRequest } from "@ownmcp.dev/actions/clients";
import { ClientProfile, ClientRegistration, RegistrationsUnread } from "@ownmcp.dev/actions/registry";
import { CatalogError } from "@ownmcp.dev/contracts/errors";
import { GrantAccess, GrantSave, Level, type Principal } from "@ownmcp.dev/contracts/grant";
import { defaultProfile } from "@ownmcp.dev/contracts/profile";
import { Effect, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import type * as View from "effect/ui/View";
import { engine } from "$lib/shell.ts";
import { firstTurn, Turn } from "$lib/turn.ts";
import { Holder, integrationHref } from "../access/contract.ts";
import { desktopCopy } from "../access/copy.ts";
import { dirty, levelWord, payload, setNewAccounts, start } from "../access/draft.ts";
import { accessReads, accountRows, accountsOf, allowsEverything, Changed, changedLine, DraftModel, isCurrent, newAccountsLevel, received, save, Snapshot } from "../access/reads.ts";
import { runs, StateBadge } from "../account-state.ts";
import { nameOf } from "../assistant-programs.ts";
import { clientOf, ListedProfile, readAssistants, SetupBadge, Silent, silentLines, silentOf, Standing, standingOf, useLine, wayBack } from "../assistant-state.ts";
import { failureText, type Place, places } from "../catalog.ts";
import { Halted, halted } from "../halts.ts";
import { followHalts } from "../halts-run.ts";
import { KeepFocus } from "../keep-focus.ts";
import { Notice } from "../locked.ts";
import { Logo, ProgramLogo } from "../logo.ts";
import { openRegistration, RegistrationRead } from "../registration-reads.ts";
import { RemoveQuestion } from "../registration-remove.ts";
import { pageLine, principalOf } from "../registration-state.ts";
import { About, LoadingLine, NeutralLogo, NewBadge, NewNotice, StateNotice, UnreadNotice } from "../registration-view.ts";
import { Button } from "../ui/button.ts";
import { DropdownMenu } from "../ui/dropdown-menu.ts";
import { Icon } from "../ui/icon.ts";
import { AlertCircleIcon, ChevronDownIcon, ChevronRightIcon, InfoIcon, PlusIcon } from "../ui/icons.ts";
import { Switch } from "../ui/switch.ts";
import { waitingOrFailure } from "./lines.ts";
import { inTurn, type Read, rereading, rereadingAside } from "./reads.ts";

const Shown = Schema.Struct({ profile: ListedProfile, standing: Standing, silent: Schema.NullOr(Silent), client: Schema.NullOr(ConnectRequest.fields.client) });

type Shown = typeof Shown.Type;

export const Leaves = Schema.Struct({ client: ConnectRequest.fields.client, ended: Schema.Boolean });

const leavesOf = ({ profile, client }: Shown) => (client === null || profile.id === defaultProfile ? null : { client, ended: profile.disconnected === true });

const AssistantMessage = UiSchema.TaggedEnum({
  Read: { shown: Shown, holdsNotice: Schema.Boolean, at: Schema.Number },
  ReadRegistration: { read: RegistrationRead, isNew: Schema.Boolean, at: Schema.Number },
  Failed: { failure: Schema.NullOr(Schema.String), at: Schema.Number },
  Toggled: { desktopControl: Schema.Boolean },
  Grouped: { profile: Schema.NullOr(ClientProfile), failure: Schema.NullOr(Schema.String), at: Schema.Number },
  AccessRead: { snapshot: Snapshot, asked: Turn },
  AccessFailed: { failure: Schema.NullOr(Schema.String) },
  ChangedMenu: { open: Schema.Boolean },
  PickedNewAccounts: { level: Level },
  Cancelled: {},
  SaveRequested: {},
  Saved: { access: GrantAccess, at: Turn },
  SaveRefused: { error: CatalogError, snapshot: Schema.NullOr(Snapshot), at: Turn },
  ClickedConnect: { client: ConnectRequest.fields.client },
  ClosedQuestion: {},
  SawHalts: { halted: Halted },
  Removed: {},
});

const AssistantEvents = UiSchema.TaggedEnum({
  Named: { label: Schema.NullOr(Schema.String), leaves: Schema.NullOr(Leaves) },
  AskedConnect: { client: ConnectRequest.fields.client, profile: Schema.String },
  DismissedRemove: {},
  Removed: {},
});

const namedIn = (shown: Shown | null, registration: ClientRegistration | null = null) => (shown === null ? { label: registration?.name ?? null, leaves: null } : { label: nameOf(shown.profile), leaves: leavesOf(shown) });

const profileIn = (profiles: ReadonlyArray<ListedProfile>, id: string) => {
  const found = profiles.find((held) => held.id === id);
  return found === undefined
    ? Effect.fail<CatalogError>({ _tag: "InputInvalid", details: [{ origin: "core", text: "No client profile has this name on this device." }, { origin: "caller", text: id }], paths: ["/principal/profile"] })
    : Effect.succeed(found);
};

export const profileOf = (id: string) => Effect.scoped(Effect.flatMap(engine, (client) => Effect.flatMap(client["client list"]({ profilesOnly: true }), ({ profiles }) => profileIn(profiles, id))));

const shownOf = (id: string) => Effect.flatMap(readAssistants, ({ profiles, setup }) => Effect.map(profileIn(profiles, id), (profile): Shown => ({ profile, standing: standingOf(profile, setup), silent: silentOf(profile, setup), client: clientOf(profile, setup) })));

const grouped = (read: Read<ClientProfile | ClientRegistration>) => AssistantMessage.Grouped("failure" in read ? { profile: null, failure: read.failure, at: read.at } : { profile: "id" in read.answer ? read.answer : null, failure: null, at: read.at });

class GroupClient extends Command.Service<GroupClient>()("ownmcp/GroupClient", {
  args: { id: Schema.String, desktopControl: Schema.Boolean },
  success: AssistantMessage,
}) {
  static readonly layer = this.toLayer((payload) => Effect.map(inTurn(Effect.scoped(Effect.flatMap(engine, (client) => client["client group"](payload))), places.control), grouped));
}

class SaveAccess extends Command.Service<SaveAccess>()("ownmcp/SaveAccess", {
  args: { payload: GrantSave },
  success: AssistantMessage,
}) {
  static readonly layer = this.toLayer(({ payload }) =>
    Effect.map(save(payload), (saving) => {
      switch (saving._tag) {
        case "Saved":
          return AssistantMessage.Saved({ access: saving.access, at: saving.at });
        case "Refused":
          return AssistantMessage.SaveRefused({ error: saving.error, snapshot: saving.snapshot, at: saving.at });
      }
    }),
  );
}

type Kind =
  | { readonly kind: "profile"; readonly id: string; readonly principal: Principal; readonly place: Place }
  | { readonly kind: "app"; readonly id: string; readonly app: typeof desktopCopy; readonly principal: Principal; readonly place: Place }
  | { readonly kind: "registration"; readonly id: string; readonly place: Place };

export const kindOf = (holder: Holder): Kind => {
  switch (holder.entry) {
    case "stdio":
      return { kind: "profile", id: holder.profile, principal: holder, place: places.assistant };
    case "desktop":
      return { kind: "app", id: holder.entry, app: desktopCopy, principal: holder, place: places.appAccess };
    case "registration":
      return { kind: "registration", id: holder.clientId, place: places.assistant };
  }
};

const levels = (["readWrite", "read", "none"] as const).map((value) => ({ value, label: levelWord[value] }));

const actionsOff = (count: number) => (count === 1 ? "1 action off" : `${count} actions off`);

const AccessView = Schema.Struct({ draft: DraftModel, accounts: Snapshot.fields.accounts, offered: Snapshot.fields.offered, changed: Changed });

const lost = ({ profile, standing }: Shown) => {
  const name = nameOf(profile);
  if (profile.disconnected === true) return `${name} is disconnected`;
  return standing === "needsSetup" ? `${name} still looks for an earlier OwnMCP on this device` : undefined;
};

const connectsAgain = (shown: Shown) => lost(shown) !== undefined && shown.client !== null;

const isInNotice = () => document.activeElement?.closest("[data-part=notice]") != null;

export const AssistantNoDeps = Html.component({
  name: "Assistant",
  props: Schema.Struct({ holder: Holder, waiting: Schema.NullOr(Schema.String), every: Schema.Number, connecting: Schema.Boolean, asksToRemove: Schema.Boolean }),
  model: Schema.Struct({
    shown: Schema.NullOr(Shown),
    registration: Schema.NullOr(ClientRegistration),
    isNew: Schema.Boolean,
    listUnread: Schema.NullOr(RegistrationsUnread),
    failure: Schema.NullOr(Schema.String),
    unread: Schema.NullOr(Schema.String),
    pending: Schema.Boolean,
    now: Schema.Number,
    access: Schema.NullOr(AccessView),
    accessFailure: Schema.NullOr(Schema.String),
    accessUnread: Schema.NullOr(Schema.String),
    saving: Schema.Boolean,
    savedAt: Turn,
    menuOpen: Schema.Boolean,
    halted: Halted,
  }),
  message: AssistantMessage,
  events: AssistantEvents,
}).make({
  init: () => ({ shown: null, registration: null, isNew: false, listUnread: null, failure: null, unread: null, pending: false, now: 0, access: null, accessFailure: null, accessUnread: null, saving: false, savedAt: firstTurn, menuOpen: false, halted: {} }),
  update: ($, message) => {
    const { access, shown: held, registration } = $.model;
    return AssistantMessage.match(message, {
      Read: ({ shown, holdsNotice, at }) => {
        const evolved = $.evolve({ shown, failure: null, unread: null, now: at }).emit(AssistantEvents.Named(namedIn(shown)));
        return holdsNotice && !connectsAgain(shown) ? evolved.run(KeepFocus.make().pipe(Command.asNoop)) : evolved;
      },
      ReadRegistration: ({ read, isNew, at }) => {
        const next = "unread" in read ? registration : read.registration;
        return $.evolve({ registration: next, isNew: $.model.isNew || isNew, listUnread: "unread" in read ? read.unread : null, unread: null, now: at }).emit(AssistantEvents.Named(namedIn(null, next)));
      },
      Failed: ({ failure, at }) => $.evolve({ unread: failure, now: at }).emit(AssistantEvents.Named(namedIn(held, registration))),
      Toggled: ({ desktopControl }) => {
        const { kind, id } = kindOf($.props.holder);
        return kind !== "profile" ? $ : $.evolve({ pending: true }).run(GroupClient.make({ id, desktopControl }));
      },
      Grouped: ({ profile, failure, at }) =>
        profile === null || held === null
          ? $.evolve({ failure, unread: null, pending: false, now: at })
          : $.evolve({ shown: { ...held, profile: { ...held.profile, ...profile } }, failure: null, unread: null, pending: false, now: at }).emit(AssistantEvents.Named(namedIn({ ...held, profile: { ...held.profile, ...profile } }))),
      AccessRead: ({ snapshot, asked }) =>
        isCurrent(asked, $.model)
          ? $.evolve({ access: { ...received(access?.draft ?? null, access?.changed ?? [], snapshot), accounts: snapshot.accounts, offered: snapshot.offered }, accessFailure: null, accessUnread: null })
          : $,
      AccessFailed: ({ failure }) => $.evolve({ accessUnread: failure }),
      ChangedMenu: ({ open }) => $.evolve({ menuOpen: open }),
      PickedNewAccounts: ({ level }) =>
        access === null || level === newAccountsLevel(access.draft.grant)
          ? $.evolve({ menuOpen: false })
          : $.evolve({ menuOpen: false, access: { ...access, draft: setNewAccounts(access.draft, accountsOf(access.accounts), level) } }),
      Cancelled: () => (access === null ? $ : $.evolve({ access: { ...access, draft: start(access.draft.saved, access.draft.revision, accountsOf(access.accounts)), changed: [] } }).run(KeepFocus.make().pipe(Command.asNoop))),
      SaveRequested: () => (access === null || $.model.saving ? $ : $.evolve({ saving: true }).run(SaveAccess.make({ payload: payload(access.draft) }))),
      Saved: ({ access: saved, at }) =>
        access === null
          ? $.evolve({ saving: false, savedAt: at })
          : $.evolve({ saving: false, savedAt: at, accessFailure: null, accessUnread: null, access: { ...access, draft: start(saved.grant, saved.revision, accountsOf(access.accounts)), changed: [] } }).run(KeepFocus.make().pipe(Command.asNoop)),
      SaveRefused: ({ error, snapshot, at }) =>
        $.evolve({
          saving: false,
          savedAt: at,
          accessFailure: error._tag === "SettingsConflict" ? null : failureText(error, places.saveAccess),
          accessUnread: null,
          access: snapshot === null ? access : { ...received(access?.draft ?? null, access?.changed ?? [], snapshot), accounts: snapshot.accounts, offered: snapshot.offered },
        }),
      ClickedConnect: ({ client }) => (held === null ? $ : $.emit(AssistantEvents.AskedConnect({ client, profile: held.profile.id }))),
      SawHalts: ({ halted }) => $.evolve({ halted }),
      ClosedQuestion: () => $.emit(AssistantEvents.DismissedRemove()),
      Removed: () => $.emit(AssistantEvents.Removed()),
    });
  },
  subscriptions: ({ props: { holder, every }, model: { registration } }) => {
    const held = kindOf(holder);
    const { id, place } = held;
    const principal = held.kind === "registration" ? registration && principalOf(registration) : held.principal;
    return [
      Subscription.make("follow halts", followHalts),
      Subscription.make("halts", Stream.map(halted, (halted) => AssistantMessage.SawHalts({ halted }))),
      ...(held.kind === "profile"
        ? [
            Subscription.make(
              `profile ${id} ${every}`,
              rereading(shownOf(id), place, every).pipe(Stream.map((read) => ("failure" in read ? AssistantMessage.Failed(read) : AssistantMessage.Read({ shown: read.answer, holdsNotice: isInNotice(), at: read.at })))),
            ),
          ]
        : []),
      ...(held.kind === "registration"
        ? [
            Subscription.make(
              `registration ${id}`,
              rereadingAside(openRegistration(id), place).pipe(Stream.map((read) => ("failure" in read ? AssistantMessage.Failed(read) : AssistantMessage.ReadRegistration({ ...read.answer, at: read.at })))),
            ),
          ]
        : []),
      ...(principal === null
        ? []
        : [
            Subscription.make(
              `access ${id}`,
              accessReads(principal, place).pipe(Stream.map((read) => ("failure" in read ? AssistantMessage.AccessFailed(read) : AssistantMessage.AccessRead(read.answer)))),
            ),
          ]),
    ];
  },
  view: (h, model) => {
    const { waiting, connecting, asksToRemove } = h.props;
    const { shown, registration, isNew, listUnread, now } = model;
    const profile = shown?.profile ?? null;
    const held = kindOf(h.props.holder);
    const principal = held.kind === "registration" ? registration && principalOf(registration) : held.principal;
    const access = principal === null ? null : model.access;
    const editing = access !== null && dirty(access.draft);
    const failure = model.unread ?? (listUnread === null ? model.accessUnread : null) ?? model.failure ?? model.accessFailure;
    const name = held.kind === "app" ? held.app.name : registration !== null ? "this assistant" : profile === null ? null : nameOf(profile);
    const actions = editing
      ? h.div.class("flex shrink-0 items-center gap-2").children(
          Button(h, { variant: "outline", props: { disabled: model.saving, focusableWhenDisabled: true }, onPress: AssistantMessage.Cancelled() }).children("Cancel"),
          Button(h, { props: { disabled: model.saving, focusableWhenDisabled: true }, onPress: AssistantMessage.SaveRequested() }).children("Save"),
        )
      : null;
    const reason = shown === null ? undefined : lost(shown);
    const noticeOf = (key: string, line: string, more: ReadonlyArray<View.Input<typeof AssistantMessage.Type>>, action: View.Input<typeof AssistantMessage.Type> = null) =>
      h.div.key(key).attrs({ role: "alert", "data-part": key }).class("flex items-center gap-3 rounded-[10px] border px-4 py-3").children(
        h.span.class("self-start pt-0.5").children(Icon(h, AlertCircleIcon, { class: "size-4 shrink-0" })),
        h.div.class("flex min-w-0 grow flex-col").children(
          h.p.class("text-sm leading-5 font-medium").children(line),
          h.p.class("text-muted-foreground text-sm leading-5 text-pretty wrap-anywhere").children(...more),
        ),
        action,
      );
    const notice =
      shown === null || reason === undefined
        ? null
        : noticeOf(
            "notice",
            reason,
            ["It cannot reach your accounts until you connect it again."],
            shown.client === null
              ? null
              : Button(h, { size: "sm", class: "shrink-0", props: { disabled: connecting, focusableWhenDisabled: true }, onPress: AssistantMessage.ClickedConnect({ client: shown.client }) })
                  .attr("aria-haspopup", "dialog")
                  .children("Connect again"),
          );
    const back = shown === null || reason !== undefined ? null : wayBack(shown.profile, shown.client);
    const silent = shown === null || shown.silent === null ? null : silentLines(shown.profile, shown.silent);
    const silentNotice = silent === null ? null : noticeOf("silent", silent.reason, [silent.next[0], h.bdi.children(silent.next[1]), silent.next[2]]);
    return h.div.class("contents").children(
      held.kind === "registration" && registration === null && listUnread === null && model.unread === null && waiting === null ? LoadingLine(h) : null,
      listUnread === null ? null : UnreadNotice(h, { unread: listUnread, waits: waiting !== null }),
      name === null
        ? null
        : h.div.class("contents").children(
            registration !== null
              ? h.div.class("flex items-center gap-3").children(
                  NeutralLogo(h),
                  h.div.class("flex min-w-0 grow flex-col").children(
                    h.div.class("flex min-w-0 items-center gap-2").children(h.p.class("truncate text-sm leading-5 font-medium").children(h.bdi.children(registration.name)), isNew ? NewBadge(h) : null),
                    h.p.class("text-muted-foreground text-sm leading-5 text-pretty").children(pageLine(registration, now)),
                  ),
                  actions,
                )
              : shown === null || profile === null
                ? actions === null
                  ? null
                  : h.div.class("flex justify-end").children(actions)
                : h.div.class("flex items-center gap-3").children(
                    ProgramLogo(h, profile),
                    h.div.class("flex min-w-0 grow flex-col").children(
                      h.div.class("flex min-w-0 items-center gap-2").children(h.p.class("truncate text-sm leading-5 font-medium").children(nameOf(profile)), shown.standing === "needsSetup" ? SetupBadge(h) : null),
                      h.p.class("text-muted-foreground truncate text-sm leading-5").children(useLine(profile, shown.standing, model.now, "On this device")),
                    ),
                    actions,
                  ),
            notice,
            silentNotice,
            back === null ? null : Notice(h, { role: "status", icon: InfoIcon, title: back }).key("back"),
            registration === null ? null : StateNotice(h, registration, now),
            registration === null || !isNew || (access === null && model.accessUnread === null) ? null : NewNotice(h, registration, { now, everything: access !== null && allowsEverything(access.draft, access.accounts, access.offered) }),
            access === null || principal === null
              ? null
              : h.section.key("accounts").class("flex flex-col gap-2").attr("aria-labelledby", "accounts-heading").children(
                  h.h2.attr("id", "accounts-heading").class("text-muted-foreground text-xs leading-4 font-medium").children(`Accounts ${name} can use`),
                  access.changed.length === 0 ? null : h.p.attr("role", "status").class("text-sm leading-5").children(changedLine(access.changed)),
                  h.ul.class("bg-background divide-y overflow-hidden rounded-[10px] border").children(
                    ...accountRows(access.draft, access.accounts, access.offered).map((row) =>
                      h.li.key(row.key).attr("data-account", row.key).children(
                        h.a.class("flex min-h-14 items-center gap-3 px-4 py-2").attr("href", integrationHref(principal, row)).children(
                        h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(
                          row.logo === null ? null : Logo(h, row.logo, { class: "size-5" }),
                        ),
                        h.div.class("flex min-w-0 grow flex-col").children(
                          h.p.class("truncate text-sm leading-5 font-medium").children(row.integration),
                          h.p.class("text-muted-foreground truncate text-sm leading-5").children(row.label),
                        ),
                        runs(row.state, model.halted[row.selector]) ? null : StateBadge(h, row.state, { halt: model.halted[row.selector] }),
                        h.div.class("flex w-36 shrink-0 flex-col px-2.5").children(
                          h.p.class("text-sm leading-5").children(levelWord[row.level]),
                          row.off === 0 ? null : h.p.class("text-muted-foreground text-xs leading-4").children(actionsOff(row.off)),
                        ),
                        h.span.class("hidden size-8 shrink-0 items-center justify-center rounded-lg sm:flex").children(Icon(h, ChevronRightIcon, { class: "text-muted-foreground size-4" })),
                        ),
                      ),
                    ),
                    h.li.key("new-accounts").class("flex min-h-14 items-center gap-3 px-4 py-2").children(
                      h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(Icon(h, PlusIcon, { class: "text-muted-foreground size-5" })),
                      h.div.class("flex min-w-0 grow flex-col").children(
                        h.p.attr("id", "new-accounts").class("truncate text-sm leading-5 font-medium").children("New accounts"),
                        h.p.class("text-muted-foreground truncate text-sm leading-5").children("Accounts you add later"),
                      ),
                      DropdownMenu(h, {
                        key: "new-accounts-level",
                        props: { open: model.menuOpen, items: levels, disabled: model.saving },
                        trigger: (element) =>
                          Button(h, { variant: "ghost", element, class: "w-36 shrink-0 justify-between sm:w-47 sm:pr-2" })
                            .attr("aria-describedby", "new-accounts")
                            .children(levelWord[newAccountsLevel(access.draft.grant)], Icon(h, ChevronDownIcon, { class: "text-muted-foreground" })),
                        onOpenChange: (open) => AssistantMessage.ChangedMenu({ open }),
                        onPick: (level) => AssistantMessage.PickedNewAccounts({ level }),
                      }),
                    ),
                  ),
                  access.draft.grant.newTools === "off" ? h.p.class("text-muted-foreground text-sm leading-5").children("New actions start off") : null,
                ),
            registration === null ? null : About(h, registration, now),
            profile === null
              ? null
              : h.section.key("control").class("flex flex-col gap-2").children(
                  h.h2.class("text-muted-foreground text-xs leading-4 font-medium").children(`In OwnMCP, ${nameOf(profile)} can`),
                  h.div.class("bg-background overflow-hidden rounded-[10px] border").children(
                    h.div.class("flex min-h-14 items-center gap-3 px-4 py-2").children(
                      h.div.class("flex min-w-0 grow flex-col").children(
                        h.label.class("truncate text-sm leading-5 font-medium").attr("for", "desktop-control").children("Change OwnMCP settings"),
                        h.p.class("text-muted-foreground text-xs leading-4 text-pretty").children("Start sign-ins, pause or remove accounts, and set limits or active times at any time. OwnMCP does not ask you first."),
                      ),
                      Switch(h, {
                        props: { checked: profile.desktopControl, readOnly: model.pending },
                        onToggle: ({ checked }) => AssistantMessage.Toggled({ desktopControl: checked }),
                        class: "data-readonly:cursor-not-allowed data-readonly:opacity-50",
                      }).attr("id", "desktop-control"),
                    ),
                  ),
                ),
          ),
      waitingOrFailure(h, { loaded: name !== null && (access !== null || principal === null), waiting, failure }),
      registration === null
        ? null
        : RemoveQuestion(h, {
            key: "remove",
            props: { open: asksToRemove, clientId: registration.clientId, assistant: registration.name },
            onEmit: { Removed: () => AssistantMessage.Removed(), Dismissed: () => AssistantMessage.ClosedQuestion() },
          }),
    );
  },
});

export const Assistant = AssistantNoDeps.pipe(Component.provide([GroupClient.layer, KeepFocus.layer, SaveAccess.layer]));
