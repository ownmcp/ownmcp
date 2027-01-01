import { ClientProfile, ClientRegistration, RegistrationsUnread } from "@ownmcp.dev/actions/registry";
import { CatalogError } from "@ownmcp.dev/contracts/errors";
import { GrantAccess, GrantSave, type IntegrationAction } from "@ownmcp.dev/contracts/grant";
import { Effect, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { firstTurn, Turn } from "$lib/turn.ts";
import { actionOf, commonOrigin, matches, ownOrigins, siteOf, touches } from "../access/actions.ts";
import { AccountChips, revealChip } from "../access/chips.ts";
import { Holder } from "../access/contract.ts";
import { type Account, type Action, cycle, type Draft, dirty, isNew, keyOf, levelLine, mixedReason, payload, saveNote, start, stateOf } from "../access/draft.ts";
import { accessReads, accountsOf, Changed, changedLine, DraftModel, isCurrent, labelOf, type Listed, received, save, Snapshot } from "../access/reads.ts";
import { collectiveState, type Group, type SectionLevel, sectionLevel, sectionsOf, setSection } from "../access/sections.ts";
import { nameOf } from "../assistant-programs.ts";
import { failureText, places } from "../catalog.ts";
import { KeepFocus } from "../keep-focus.ts";
import { readRegistration, RegistrationRead } from "../registration-reads.ts";
import { principalOf } from "../registration-state.ts";
import { LoadingLine, StateNotice, UnreadNotice } from "../registration-view.ts";
import { Badge } from "../ui/badge.ts";
import { Button } from "../ui/button.ts";
import { Checkbox } from "../ui/checkbox.ts";
import { Icon } from "../ui/icon.ts";
import { LockIcon, SearchIcon, XIcon } from "../ui/icons.ts";
import { Input } from "../ui/input.ts";
import { Select } from "../ui/select.ts";
import { cn } from "../ui/utils.ts";
import { kindOf, profileOf } from "./Assistant.ts";
import { waitingOrFailure } from "./lines.ts";
import { rereading, rereadingAside } from "./reads.ts";

const Side = Schema.Literals(["read", "write"]);

type Side = typeof Side.Type;

export const Editing = Schema.Struct({ note: Schema.NullOr(Schema.String), saving: Schema.Boolean });

export const Pressed = Schema.Struct({ step: Schema.Literals(["save", "cancel"]), at: Schema.Number });

const IntegrationMessage = UiSchema.TaggedEnum({
  Read: { profile: ClientProfile },
  ReadRegistration: { read: RegistrationRead, at: Schema.Number },
  Failed: { failure: Schema.NullOr(Schema.String) },
  AccessRead: { snapshot: Snapshot, asked: Turn },
  AccessFailed: { failure: Schema.NullOr(Schema.String) },
  PickedAccount: { key: Schema.String, checked: Schema.Boolean },
  PickedAll: { checked: Schema.Boolean },
  FocusedChip: { key: Schema.String },
  Searched: { query: Schema.String },
  OpenedLevel: { effect: Side, open: Schema.Boolean },
  PickedLevel: { effect: Side, allowed: Schema.Boolean },
  Cycled: { names: Schema.Array(Schema.String) },
  Cancelled: {},
  SaveRequested: {},
  Saved: { access: GrantAccess, at: Turn },
  SaveRefused: { error: CatalogError, snapshot: Schema.NullOr(Snapshot), at: Turn },
});

const IntegrationEvents = UiSchema.TaggedEnum({
  Named: { holder: Schema.NullOr(Schema.String), label: Schema.NullOr(Schema.String) },
  Edited: { editing: Schema.NullOr(Editing) },
});

class SaveIntegration extends Command.Service<SaveIntegration>()("ownmcp/SaveIntegration", {
  args: { payload: GrantSave },
  success: IntegrationMessage,
}) {
  static readonly layer = this.toLayer(({ payload }) =>
    Effect.map(save(payload), (saving) => (saving._tag === "Saved" ? IntegrationMessage.Saved({ access: saving.access, at: saving.at }) : IntegrationMessage.SaveRefused({ error: saving.error, snapshot: saving.snapshot, at: saving.at }))),
  );
}

const AccessView = Schema.Struct({ draft: DraftModel, accounts: Snapshot.fields.accounts, offered: Snapshot.fields.offered, refused: Snapshot.fields.refused, changed: Changed });

type AccessView = typeof AccessView.Type;

const ownAccounts = (accounts: ReadonlyArray<Listed>, integration: string): ReadonlyArray<Account> => accountsOf(accounts.filter((held) => held.integration === integration));

const sameAccounts = (left: ReadonlyArray<Account>, right: ReadonlyArray<Account>) => left.length === right.length && left.every((account) => right.some((held) => keyOf(held) === keyOf(account)));

const withChecked = (draft: Draft, checked: ReadonlyArray<Account>): Draft => (sameAccounts(draft.checked, checked) ? { ...draft, checked } : { ...draft, checked, cycles: new Map() });

const checkedAfter = (previous: AccessView | null, accounts: ReadonlyArray<Account>, opened: string | null) => {
  const kept = accounts.filter((account) => (previous === null ? account.account === opened : previous.draft.checked.some((held) => keyOf(held) === keyOf(account))));
  return kept.length > 0 ? kept : accounts;
};

const viewOf = (previous: AccessView | null, snapshot: Snapshot, integration: string, opened: string | null): AccessView => {
  const next = received(previous?.draft ?? null, previous?.changed ?? [], snapshot);
  const checked = checkedAfter(previous, ownAccounts(snapshot.accounts, integration), opened);
  return { draft: withChecked(next.draft, checked), accounts: snapshot.accounts, offered: snapshot.offered, refused: snapshot.refused, changed: next.changed };
};

const levelItems = [
  { value: "allowed", label: "Allowed" },
  { value: "blocked", label: "Not allowed" },
] as const;

const levelValue: Record<SectionLevel, "allowed" | "blocked" | null> = { Allowed: "allowed", "Not allowed": "blocked", Differs: null };

const sentence = (effect: Side, assistant: string, integration: string) =>
  effect === "read" ? `${assistant} can look things up. Nothing changes on ${integration}.` : `${assistant} can change your ${integration}.`;

const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const subtitle = (accounts: number, actions: ReadonlyArray<IntegrationAction>) => {
  const common = commonOrigin(actions);
  const held = counted(accounts, "account", "accounts");
  if (common === null) return held;
  const every = actions.every((action) => action.origins.length === 1 && action.origins[0] === common);
  return `${held}, ${every ? "all" : "most"} actions on ${siteOf(common)}`;
};

const offeredTo = ({ access, registration }: { readonly access: AccessView | null; readonly registration: ClientRegistration | null }) => (registration !== null && principalOf(registration) === null ? null : access);

const editingOf = (model: { readonly access: AccessView | null; readonly registration: ClientRegistration | null; readonly saving: boolean }, integration: string): typeof Editing.Type | null => {
  const access = offeredTo(model);
  const offering = access?.offered[integration];
  if (access === null || offering === undefined || !dirty(access.draft)) return null;
  const labelFor = labelOf(access.accounts);
  return {
    note: saveNote(access.draft, ownAccounts(access.accounts, integration), offering.actions.map((action) => actionOf(integration, action)), (account) => labelFor(keyOf(account))),
    saving: model.saving,
  };
};

const sameEditing = Schema.toEquivalence(Schema.NullOr(Editing));

const band = "bg-muted/50 flex items-center gap-3 border-t px-4 py-3";

export const AssistantIntegrationNoDeps = Html.component({
  name: "AssistantIntegration",
  props: Schema.Struct({ holder: Holder, integration: Schema.String, account: Schema.NullOr(Schema.String), waiting: Schema.NullOr(Schema.String), pressed: Schema.NullOr(Pressed) }),
  model: Schema.Struct({
    profile: Schema.NullOr(ClientProfile),
    registration: Schema.NullOr(ClientRegistration),
    listUnread: Schema.NullOr(RegistrationsUnread),
    now: Schema.Number,
    unread: Schema.NullOr(Schema.String),
    access: Schema.NullOr(AccessView),
    accessFailure: Schema.NullOr(Schema.String),
    accessUnread: Schema.NullOr(Schema.String),
    saving: Schema.Boolean,
    savedAt: Turn,
    query: Schema.String,
    open: Schema.NullOr(Side),
  }),
  message: IntegrationMessage,
  events: IntegrationEvents,
}).make({
  init: () => ({ profile: null, registration: null, listUnread: null, now: 0, unread: null, access: null, accessFailure: null, accessUnread: null, saving: false, savedAt: firstTurn, query: "", open: null }),
  update: ($, message) => {
    const access = $.model.access;
    const { integration } = $.props;
    const label = (next: AccessView | null) => next?.offered[integration]?.label ?? null;
    const kind = kindOf($.props.holder);
    const titleOf = (held: ClientProfile | ClientRegistration | null) => (kind.kind === "app" ? kind.app.title : held === null ? null : "clientId" in held ? held.name : nameOf(held));
    const holder = $.model.profile ?? $.model.registration;
    const named = (held: ClientProfile | ClientRegistration | null, next: AccessView | null) => {
      const title = titleOf(held);
      return IntegrationEvents.Named({ holder: title, label: title === null ? null : (label(next) ?? integration) });
    };
    const edit = (change: (draft: Draft, accounts: ReadonlyArray<Account>) => Draft) =>
      access === null ? $ : $.evolve({ access: { ...access, draft: change(access.draft, ownAccounts(access.accounts, integration)) } });
    const actionsNamed = (names: ReadonlyArray<string>): ReadonlyArray<Action> =>
      (access?.offered[integration]?.actions ?? []).filter((action) => names.includes(action.name)).map((action) => actionOf(integration, action));
    const refreshed = (snapshot: Snapshot) => viewOf(access, snapshot, integration, $.props.account);
    const next = IntegrationMessage.match(message, {
      Read: ({ profile }) => {
        const evolved = $.evolve({ profile, unread: null });
        return access === null && $.model.accessUnread === null ? evolved : evolved.emit(named(profile, access));
      },
      ReadRegistration: ({ read, at }) => {
        const registration = "unread" in read ? $.model.registration : read.registration;
        const evolved = $.evolve({ registration, listUnread: "unread" in read ? read.unread : null, unread: null, now: at });
        return "registration" in read && access === null && $.model.accessUnread === null && principalOf(read.registration) !== null ? evolved : evolved.emit(named(registration, access));
      },
      Failed: ({ failure }) => $.evolve({ unread: failure }).emit(named(holder, access)),
      AccessRead: ({ snapshot, asked }) => {
        if (!isCurrent(asked, $.model)) return $;
        const next = refreshed(snapshot);
        const evolved = $.evolve({ access: next, accessFailure: null, accessUnread: null });
        return titleOf(holder) !== null && (access === null || label(access) !== label(next)) ? evolved.emit(named(holder, next)) : evolved;
      },
      AccessFailed: ({ failure }) => {
        const evolved = $.evolve({ accessUnread: failure });
        return titleOf(holder) !== null && access === null ? evolved.emit(named(holder, access)) : evolved;
      },
      PickedAccount: ({ key, checked }) =>
        edit((draft, accounts) => {
          const next = accounts.filter((account) => (keyOf(account) === key ? checked : draft.checked.some((held) => keyOf(held) === keyOf(account))));
          return next.length === 0 ? draft : withChecked(draft, next);
        }),
      PickedAll: ({ checked }) => edit((draft, accounts) => withChecked(draft, checked ? accounts : accounts.slice(0, 1))),
      FocusedChip: ({ key }) => $.run(revealChip(key)),
      Searched: ({ query }) => $.evolve({ query }),
      OpenedLevel: ({ effect, open }) => $.evolve({ open: open ? effect : null }),
      PickedLevel: ({ effect, allowed }) => (access === null ? $.evolve({ open: null }) : $.evolve({ open: null, access: { ...access, draft: setSection(access.draft, effect, allowed) } })),
      Cycled: ({ names }) => edit((draft, accounts) => cycle(draft, accounts, actionsNamed(names))),
      Cancelled: () => (access === null ? $ : $.evolve({ access: { ...access, draft: start(access.draft.saved, access.draft.revision, access.draft.checked), changed: [] } }).run(KeepFocus.make().pipe(Command.asNoop))),
      SaveRequested: () => (access === null || $.model.saving ? $ : $.evolve({ saving: true }).run(SaveIntegration.make({ payload: payload(access.draft) }))),
      Saved: ({ access: saved, at }) =>
        access === null ? $.evolve({ saving: false, savedAt: at }) : $.evolve({ saving: false, savedAt: at, accessFailure: null, accessUnread: null, access: { ...access, draft: start(saved.grant, saved.revision, access.draft.checked), changed: [] } }).run(KeepFocus.make().pipe(Command.asNoop)),
      SaveRefused: ({ error, snapshot, at }) =>
        $.evolve({ saving: false, savedAt: at, accessFailure: error._tag === "SettingsConflict" ? null : failureText(error, places.saveAccess), accessUnread: null, access: snapshot === null ? access : refreshed(snapshot) }),
    });
    const editing = editingOf(next.model, integration);
    return sameEditing(editing, editingOf($.model, integration)) ? next : next.emit(IntegrationEvents.Edited({ editing }));
  },
  subscriptions: ({ props: { holder, pressed }, model: { registration } }) => {
    const held = kindOf(holder);
    const { id, place } = held;
    const principal = held.kind === "registration" ? registration && principalOf(registration) : held.principal;
    return [
      ...(pressed === null ? [] : [Subscription.make(`press ${pressed.at}`, Stream.make(pressed.step === "save" ? IntegrationMessage.SaveRequested() : IntegrationMessage.Cancelled()))]),
      ...(held.kind === "profile"
        ? [
            Subscription.make(
              `profile ${id}`,
              rereading(profileOf(id), place).pipe(Stream.map((read) => ("failure" in read ? IntegrationMessage.Failed(read) : IntegrationMessage.Read({ profile: read.answer })))),
            ),
          ]
        : []),
      ...(held.kind === "registration"
        ? [
            Subscription.make(
              `registration ${id}`,
              rereadingAside(readRegistration(id), place).pipe(Stream.map((read) => ("failure" in read ? IntegrationMessage.Failed(read) : IntegrationMessage.ReadRegistration({ read: read.answer, at: read.at })))),
            ),
          ]
        : []),
      ...(principal === null
        ? []
        : [
            Subscription.make(
              `access ${id}`,
              accessReads(principal, place).pipe(Stream.map((read) => ("failure" in read ? IntegrationMessage.AccessFailed(read) : IntegrationMessage.AccessRead(read.answer)))),
            ),
          ]),
    ];
  },
  view: (h, model) => {
    const { integration, waiting } = h.props;
    const { registration, listUnread } = model;
    const held = kindOf(h.props.holder);
    const access = offeredTo(model);
    const offering = access?.offered[integration];
    const refusal = access?.refused[integration];
    const failure = model.unread ?? (listUnread === null ? model.accessUnread : null) ?? model.accessFailure ?? (refusal === undefined ? null : failureText(refusal, held.place));
    const alert = waitingOrFailure(h, { loaded: access !== null, waiting, failure });
    const notices = [
      held.kind === "registration" && registration === null && listUnread === null && model.unread === null && waiting === null ? LoadingLine(h) : null,
      listUnread === null ? null : UnreadNotice(h, { unread: listUnread, waits: waiting !== null }),
      registration === null ? null : StateNotice(h, registration, model.now),
    ];
    if (access === null || offering === undefined) return h.div.class("contents").children(...notices, alert);
    const assistant = held.kind === "app" ? held.app.lead : held.kind === "registration" ? "This assistant" : nameOf(model.profile ?? { id: held.id });
    const accounts = ownAccounts(access.accounts, integration);
    const draft = access.draft;
    const actions = offering.actions.map((action) => actionOf(integration, action));
    const common = commonOrigin(offering.actions);
    const searching = model.query.trim() !== "";
    const found = new Set(offering.actions.filter((action) => matches(action, model.query)).map((action) => action.name));
    const labelFor = labelOf(access.accounts);
    const name = (account: Account) => labelFor(keyOf(account));
    const note = editingOf(model, integration)?.note ?? null;

    const row = (action: Action) => {
      const state = stateOf(draft, accounts, action);
      const offered = offering.actions.find((held) => held.name === action.name);
      const where = [offered === undefined ? "Other data" : touches(offered), ...(offered === undefined ? [] : ownOrigins(offered, common).map((site) => `on ${site}`))].join(", ");
      const box = `action-${action.name}`;
      const locked = state._tag === "locked";
      const reason = state._tag === "locked" ? state.reason : state._tag === "mixed" ? mixedReason(state.on, draft.checked, name) : null;
      return h.li.key(action.name).attr("data-action", action.name).class("flex items-start gap-3 px-4 py-2 @2xl:py-2.5").children(
        Checkbox(h, {
          key: box,
          props: { id: box, checked: state._tag === "on", indeterminate: state._tag === "mixed", disabled: locked || model.saving },
          onToggle: () => IntegrationMessage.Cycled({ names: [action.name] }),
          class: "mt-0.5",
        }),
        h.div.class("flex min-w-0 grow flex-col @2xl:flex-row @2xl:flex-wrap @2xl:gap-x-4").children(
          h.label.attr("for", box).class(cn("min-w-0 text-sm leading-5 wrap-break-word @2xl:w-2/5 @2xl:shrink-0", locked && "text-muted-foreground")).children(action.label),
          h.p.class("text-muted-foreground min-w-0 grow text-sm leading-5 wrap-break-word @2xl:min-w-1/4 @2xl:basis-0").children(where),
          reason === null ? null : h.p.class(cn("min-w-0 text-sm leading-5 wrap-break-word", locked ? "text-foreground/70" : "text-muted-foreground")).children(reason),
        ),
        h.div.class("flex w-11 shrink-0 justify-end").children(isNew(draft, accounts, action) ? h.label.attr("for", box).class("flex").children(Badge(h, {}).children("New")) : null),
        Badge(h, { variant: "outline", class: cn("shrink-0", locked && "text-muted-foreground") }).children(action.effect === "write" ? "Writes" : "Reads"),
      );
    };

    const section = (effect: Side, title: "Reads" | "Writes", groups: ReadonlyArray<Group>) => {
      const all = groups.flatMap((group) => group.actions);
      const shown = groups.map((group) => ({ ...group, actions: group.actions.filter((action) => found.has(action.name)) })).filter((group) => group.actions.length > 0);
      if (all.length === 0 || shown.length === 0) return null;
      const level = sectionLevel(draft, effect);
      const collective = collectiveState(draft, accounts, all);
      const line = level === "Differs" ? levelLine(draft, name) : null;
      return h.section.key(effect).attr("aria-labelledby", `${effect}-heading`).class("bg-background overflow-hidden rounded-xl border").children(
        h.div.class("flex flex-col gap-3 p-4 md:flex-row md:items-center md:gap-4").children(
          h.div.class("flex min-w-0 grow flex-col").children(
            h.h3.attr("id", `${effect}-heading`).class("text-base leading-6 font-semibold").children(title, h.span.class("text-muted-foreground ml-1.5 text-sm font-normal").children(counted(all.length, "action", "actions"))),
            h.p.class("text-muted-foreground text-sm leading-5").children(sentence(effect, assistant, offering.label)),
          ),
          Select(h, {
            key: `${effect}-level`,
            props: { open: model.open === effect, items: levelItems, value: levelValue[level], placeholder: "Differs", disabled: model.saving },
            onOpenChange: (open) => IntegrationMessage.OpenedLevel({ effect, open }),
            onPick: (value) => IntegrationMessage.PickedLevel({ effect, allowed: value === "allowed" }),
            label: title,
            class: "w-full md:w-36",
          }),
        ),
        line === null ? null : h.div.class(band).children(h.p.attr("data-slot", "level-line").class("text-muted-foreground text-sm leading-5 text-balance").children(line)),
        level === "Not allowed"
          ? h.div.class(band).children(h.p.class("text-muted-foreground flex items-start gap-2 text-sm leading-5").children(Icon(h, LockIcon, { class: "mt-0.5 size-4 shrink-0" }), `${title} are not allowed, so these stay off. Set ${title} to Allowed to use them.`))
          : null,
        level === "Allowed" && !searching && all.length > 1
          ? h.div.class(band).children(
              Checkbox(h, {
                key: `${effect}-all`,
                props: { id: `${effect}-all`, checked: collective === "checked", indeterminate: collective === "indeterminate", disabled: model.saving },
                onToggle: () => IntegrationMessage.Cycled({ names: all.map((action) => action.name) }),
              }),
              h.label.attr("for", `${effect}-all`).class("text-sm leading-5 font-medium").children(`All ${all.length} ${title.toLowerCase()}`),
              collective === "indeterminate" ? h.p.class("text-muted-foreground -ml-1 text-sm leading-5").children("On for some") : null,
            )
          : null,
        ...shown.map((group) =>
          h.div.key(`${effect}-${group.name}`).class("border-t pt-3 pb-1 md:pb-1.5").children(
            h.h4.class("text-muted-foreground px-4 text-xs leading-4 font-medium md:pb-0.5").children(group.name),
            h.ul.class("@container").children(...group.actions.map(row)),
          ),
        ),
      );
    };

    return h.div.class("contents").children(
      ...notices,
      h.div.key("identity").class("flex min-w-0 flex-col").children(
        h.h2.class("text-xl leading-7 font-semibold wrap-break-word").children(offering.label),
        h.p.class("text-muted-foreground text-sm leading-5").children(subtitle(accounts.length, offering.actions)),
        note === null ? null : h.p.attr("data-slot", "save-note").class("text-sm leading-5 wrap-break-word lg:hidden").children(note),
      ),
      access.changed.length === 0 ? null : h.p.key("changed").attr("role", "status").class("text-sm leading-5").children(changedLine(access.changed)),
      AccountChips(h, {
        accounts: accounts.map((account) => ({ key: keyOf(account), label: name(account) })),
        checked: draft.checked.map(keyOf),
        onToggle: (key, checked) => IntegrationMessage.PickedAccount({ key, checked }),
        onAll: (checked) => IntegrationMessage.PickedAll({ checked }),
        onFocus: (key) => IntegrationMessage.FocusedChip({ key }),
      }),
      h.div.key("actions").class("flex flex-col gap-4").children(
        h.div.class("flex flex-col gap-3 md:flex-row md:items-center md:justify-between").children(
          h.h3.class("text-base leading-6 font-semibold").children("Actions"),
          h.div.class("relative w-full md:w-64").children(
            Icon(h, SearchIcon, { class: "text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" }),
            Input(h, { adornment: "leading-icon", class: cn(searching && "pr-9"), props: { value: model.query }, onUpdate: ({ value }) => IntegrationMessage.Searched({ query: value }) }).attrs({
              type: "text",
              placeholder: "Search actions",
              "aria-label": "Search actions",
            }),
            searching
              ? Button(h, { variant: "ghost", size: "icon-sm", class: "absolute inset-y-0 right-0.5 my-auto", onPress: IntegrationMessage.Searched({ query: "" }) }).attr("aria-label", "Clear search").children(Icon(h, XIcon))
              : null,
          ),
        ),
        searching ? h.p.attr("role", "status").class("text-muted-foreground text-sm leading-5").children(found.size === 1 ? "1 action matches" : `${found.size} actions match`) : null,
        h.div.class("flex flex-col gap-6").children(...sectionsOf(actions).map((held) => section(held.effect, held.title, held.groups))),
      ),
      alert,
    );
  },
});

export const AssistantIntegration = AssistantIntegrationNoDeps.pipe(Component.provide([KeepFocus.layer, SaveIntegration.layer]));
