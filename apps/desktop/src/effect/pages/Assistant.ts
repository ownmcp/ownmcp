import { ClientProfile } from "@ownmcp/actions/registry";
import { catalog, CatalogError } from "@ownmcp/contracts/errors";
import { GrantAccess, GrantSave, Level, Principal } from "@ownmcp/contracts/grant";
import { Effect, Result, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { engine } from "$lib/shell.ts";
import { desktopCopy } from "../access/copy.ts";
import { levelWord, payload, setNewAccounts, start } from "../access/draft.ts";
import { accessReads, accountRows, accountsOf, DraftModel, dirty, labelOf, newAccountsLevel, received, save, Snapshot } from "../access/reads.ts";
import { Badge } from "../ui/badge.ts";
import { Button } from "../ui/button.ts";
import { DropdownMenu } from "../ui/dropdown-menu.ts";
import { Icon } from "../ui/icon.ts";
import { BotIcon, ChevronDownIcon, ChevronRightIcon, PlusIcon } from "../ui/icons.ts";
import { Switch } from "../ui/switch.ts";
import { cn } from "../ui/utils.ts";
import { AppRoute } from "../routes.ts";
import { lastUse } from "./Assistants.ts";
import { inTurn, type Read, rereading } from "./reads.ts";

const AssistantMessage = UiSchema.TaggedEnum({
  Read: { profile: ClientProfile, at: Schema.Number },
  Failed: { failure: Schema.String, at: Schema.Number },
  Toggled: { desktopControl: Schema.Boolean },
  Grouped: { profile: Schema.NullOr(ClientProfile), failure: Schema.NullOr(Schema.String), at: Schema.Number },
  AccessRead: { snapshot: Snapshot },
  AccessFailed: { error: CatalogError },
  ChangedMenu: { open: Schema.Boolean },
  PickedNewAccounts: { level: Level },
  Cancelled: {},
  SaveRequested: {},
  Saved: { access: GrantAccess },
  SaveRefused: { error: CatalogError, snapshot: Schema.NullOr(Snapshot) },
});

const AssistantEvents = UiSchema.TaggedEnum({
  Named: { label: Schema.NullOr(Schema.String) },
});

export const profileOf = (id: string) =>
  Effect.scoped(
    Effect.flatMap(engine, (client) =>
      Effect.flatMap(client["client list"]({}), ({ profiles }) => {
        const found = profiles.find((held) => held.id === id);
        return found === undefined
          ? Effect.fail<CatalogError>({ _tag: "InputInvalid", details: [{ origin: "core", text: "No client profile has this name on this device." }, { origin: "caller", text: id }] })
          : Effect.succeed(found);
      }),
    ),
  );

const grouped = (read: Read<ClientProfile>) => AssistantMessage.Grouped("failure" in read ? { profile: null, failure: read.failure, at: read.at } : { profile: read.answer, failure: null, at: read.at });

class GroupClient extends Command.Service<GroupClient>()("ownmcp/GroupClient", {
  args: { id: Schema.String, desktopControl: Schema.Boolean },
  success: AssistantMessage,
}) {
  static readonly layer = this.toLayer((payload) => Effect.map(inTurn(Effect.scoped(Effect.flatMap(engine, (client) => client["client group"](payload)))), grouped));
}

class SaveAccess extends Command.Service<SaveAccess>()("ownmcp/SaveAccess", {
  args: { payload: GrantSave },
  success: AssistantMessage,
}) {
  static readonly layer = this.toLayer(({ payload }) =>
    Effect.map(save(payload), (saving) => {
      switch (saving._tag) {
        case "Saved":
          return AssistantMessage.Saved({ access: saving.access });
        case "Refused":
          return AssistantMessage.SaveRefused({ error: saving.error, snapshot: saving.snapshot });
      }
    }),
  );
}

export const nameOf = (profile: ClientProfile) => profile.label ?? profile.id;

const levels = (["readWrite", "read", "none"] as const).map((value) => ({ value, label: levelWord[value] }));

const logoClass = "bg-foreground size-5 [mask-image:var(--logo)] [mask-position:center] [mask-repeat:no-repeat] [mask-size:contain]";

const logoImage = (svg: string) => `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;

const stateWord = { paused: "Paused", signedOut: "Signed out" } as const;

const actionsOff = (count: number) => (count === 1 ? "1 action off" : `${count} actions off`);

const integrationHref = (principal: Principal, row: { readonly slug: string; readonly selector: string }) =>
  `${principal.entry === "stdio" ? AppRoute.AssistantIntegration.href({ params: { id: principal.profile, integration: row.slug } }) : AppRoute.AccessIntegration.href({ params: { integration: row.slug } })}?account=${encodeURIComponent(row.selector)}`;

const changedLine = (names: ReadonlyArray<string>) => `${names.join(", ")} changed outside this page.`;

const AccessView = Schema.Struct({ draft: DraftModel, accounts: Snapshot.fields.accounts, offered: Snapshot.fields.offered, changed: Schema.Array(Schema.String) });

export const AssistantNoDeps = Html.component({
  name: "Assistant",
  props: Schema.Struct({ principal: Principal }),
  model: Schema.Struct({
    profile: Schema.NullOr(ClientProfile),
    failure: Schema.NullOr(Schema.String),
    pending: Schema.Boolean,
    now: Schema.Number,
    access: Schema.NullOr(AccessView),
    accessFailure: Schema.NullOr(Schema.String),
    saving: Schema.Boolean,
    menuOpen: Schema.Boolean,
  }),
  message: AssistantMessage,
  events: AssistantEvents,
}).make({
  init: () => ({ profile: null, failure: null, pending: false, now: 0, access: null, accessFailure: null, saving: false, menuOpen: false }),
  update: ($, message) => {
    const access = $.model.access;
    return AssistantMessage.match(message, {
      Read: ({ profile, at }) => $.evolve({ profile, failure: null, now: at }).emit(AssistantEvents.Named({ label: nameOf(profile) })),
      Failed: ({ failure, at }) => $.evolve({ failure, now: at }).emit(AssistantEvents.Named({ label: $.model.profile === null ? null : nameOf($.model.profile) })),
      Toggled: ({ desktopControl }) => ($.props.principal.entry === "stdio" ? $.evolve({ pending: true }).run(GroupClient.make({ id: $.props.principal.profile, desktopControl })) : $),
      Grouped: ({ profile, failure, at }) =>
        profile === null ? $.evolve({ failure, pending: false, now: at }) : $.evolve({ profile, failure: null, pending: false, now: at }).emit(AssistantEvents.Named({ label: nameOf(profile) })),
      AccessRead: ({ snapshot }) => $.evolve({ access: { ...received(access?.draft ?? null, access?.changed ?? [], snapshot), accounts: snapshot.accounts, offered: snapshot.offered }, accessFailure: null }),
      AccessFailed: ({ error }) => $.evolve({ accessFailure: catalog[error._tag].summary }),
      ChangedMenu: ({ open }) => $.evolve({ menuOpen: open }),
      PickedNewAccounts: ({ level }) =>
        access === null || level === newAccountsLevel(access.draft.grant)
          ? $.evolve({ menuOpen: false })
          : $.evolve({ menuOpen: false, access: { ...access, draft: setNewAccounts(access.draft, accountsOf(access.accounts), level) } }),
      Cancelled: () => (access === null ? $ : $.evolve({ access: { ...access, draft: start(access.draft.saved, access.draft.revision, accountsOf(access.accounts)), changed: [] } })),
      SaveRequested: () => (access === null || $.model.saving ? $ : $.evolve({ saving: true }).run(SaveAccess.make({ payload: payload(access.draft) }))),
      Saved: ({ access: saved }) =>
        access === null
          ? $.evolve({ saving: false })
          : $.evolve({ saving: false, accessFailure: null, access: { ...access, draft: start(saved.grant, saved.revision, accountsOf(access.accounts)), changed: [] } }),
      SaveRefused: ({ error, snapshot }) =>
        $.evolve({
          saving: false,
          accessFailure: error._tag === "SettingsConflict" ? null : catalog[error._tag].summary,
          access: snapshot === null ? access : { ...received(access?.draft ?? null, access?.changed ?? [], snapshot), accounts: snapshot.accounts, offered: snapshot.offered },
        }),
    });
  },
  subscriptions: ({ props: { principal } }) => [
    ...(principal.entry === "stdio"
      ? [
          Subscription.make(
            `profile ${principal.profile}`,
            rereading(profileOf(principal.profile)).pipe(Stream.map((read) => ("failure" in read ? AssistantMessage.Failed(read) : AssistantMessage.Read({ profile: read.answer, at: read.at })))),
          ),
        ]
      : []),
    Subscription.make(
      `access ${principal.profile ?? principal.entry}`,
      accessReads(principal).pipe(
        Stream.map((result) => (Result.isSuccess(result) ? AssistantMessage.AccessRead({ snapshot: result.success }) : AssistantMessage.AccessFailed({ error: result.failure }))),
      ),
    ),
  ],
  view: (h, model) => {
    const { principal } = h.props;
    const profile = model.profile;
    const access = model.access;
    const editing = access !== null && dirty(access.draft);
    const failure = model.failure ?? model.accessFailure;
    const name = principal.entry === "desktop" ? desktopCopy.name : profile === null ? null : nameOf(profile);
    const actions = editing
      ? h.div.class("flex shrink-0 items-center gap-2").children(
          Button(h, { variant: "outline", props: { disabled: model.saving }, onPress: AssistantMessage.Cancelled() }).children("Cancel"),
          Button(h, { props: { disabled: model.saving }, onPress: AssistantMessage.SaveRequested() }).children("Save"),
        )
      : null;
    return h.div.class("contents").children(
      name === null
        ? null
        : h.div.class("contents").children(
            profile === null
              ? actions === null
                ? null
                : h.div.class("flex justify-end").children(actions)
              : h.div.class("flex items-center gap-3").children(
                  h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(Icon(h, BotIcon, { class: "size-5" })),
                  h.div.class("flex min-w-0 grow flex-col").children(
                    h.p.class("truncate text-sm leading-5 font-medium").children(nameOf(profile)),
                    h.p.class("text-muted-foreground truncate text-sm leading-5").children(`On this device, ${lastUse(profile, model.now).toLowerCase()}`),
                  ),
                  actions,
                ),
            access === null
              ? null
              : h.section.key("accounts").class("flex flex-col gap-2").attr("aria-labelledby", "accounts-heading").children(
                  h.h2.attr("id", "accounts-heading").class("text-muted-foreground text-xs leading-4 font-medium").children(`Accounts ${name} can use`),
                  access.changed.length === 0 ? null : h.p.attr("role", "status").class("text-sm leading-5").children(changedLine(access.changed.map(labelOf(access.accounts)))),
                  h.ul.class("bg-background divide-y overflow-hidden rounded-[10px] border").children(
                    ...accountRows(access.draft, access.accounts, access.offered).map((row) =>
                      h.li.key(row.key).attr("data-account", row.key).children(
                        h.a.class("flex min-h-14 items-center gap-3 px-4 py-2").attr("href", integrationHref(principal, row)).children(
                        h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(
                          row.logo === null ? null : h.span.attrs({ "data-slot": "integration-logo", "aria-hidden": "true" }).class(logoClass).style({ "--logo": logoImage(row.logo) }),
                        ),
                        h.div.class("flex min-w-0 grow flex-col").children(
                          h.p.class("truncate text-sm leading-5 font-medium").children(row.integration),
                          h.p.class("text-muted-foreground truncate text-sm leading-5").children(row.label),
                        ),
                        row.state === "active"
                          ? null
                          : Badge(h, { variant: "outline" }).children(
                              h.span.class(cn("size-1.5 rounded-full", row.state === "signedOut" ? "bg-destructive" : "bg-muted-foreground")).attr("aria-hidden", "true"),
                              stateWord[row.state],
                            ),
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
            profile === null
              ? null
              : h.section.key("control").class("flex flex-col gap-2").children(
                  h.h2.class("text-muted-foreground text-xs leading-4 font-medium").children(`In OwnMCP, ${nameOf(profile)} can`),
                  h.div.class("bg-background overflow-hidden rounded-[10px] border").children(
                    h.div.class("flex h-14 items-center gap-3 px-4").children(
                      h.div.class("flex min-w-0 grow flex-col").children(
                        h.label.class("truncate text-sm leading-5 font-medium").attr("for", "desktop-control").children("Change OwnMCP settings"),
                        h.p.class("text-muted-foreground truncate text-xs leading-4").children("Pause accounts, set limits and working times when you ask it to"),
                      ),
                      Switch(h, {
                        props: { checked: profile.desktopControl, disabled: model.pending },
                        onToggle: ({ checked }) => AssistantMessage.Toggled({ desktopControl: checked }),
                      }).attr("id", "desktop-control"),
                    ),
                  ),
                ),
          ),
      failure === null ? null : h.p.attr("role", "alert").class("text-destructive text-sm").children(failure),
    );
  },
});

export const Assistant = AssistantNoDeps.pipe(Component.provide([GroupClient.layer, SaveAccess.layer]));
