import type { CatalogError } from "@ownmcp/contracts/errors";
import { AccountList } from "@ownmcp/contracts/grant";
import { Effect, Result, Schema, Stream } from "effect";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { answered, draftOf, failed, keepDraft, openAccount, submissionFor } from "$lib/drafts.ts";
import { engine } from "$lib/shell.ts";
import { desktop, integrationHref, listAccounts } from "../access/contract.ts";
import { desktopCopy } from "../access/copy.ts";
import { CatalogTool, failureText, fieldNames, inputFor, listCatalog, mayHaveArrived, missingText, missingTool, places } from "../catalog.ts";
import { PlayIcon } from "../icons.ts";
import { AppRoute } from "../routes.ts";
import { Button } from "../ui/button.ts";
import { Icon } from "../ui/icon.ts";
import { Input } from "../ui/input.ts";
import { Label } from "../ui/label.ts";
import { Select } from "../ui/select.ts";
import { inTurnResult, rereading } from "./reads.ts";

const Field = Schema.Struct({ key: Schema.String, value: Schema.String });

const Inputs = Schema.Array(Schema.Tuple([Schema.String, Schema.String]));

const submissionKey = ({ integration, name }: { readonly integration: string; readonly name: string }) => JSON.stringify([integration, name]);

type Field = typeof Field.Type;

const Accounts = AccountList.fields.accounts;

const Account = UiSchema.TaggedEnum({
  None: {},
  Preset: { selector: Schema.String },
  Asked: {},
  Chosen: { selector: Schema.String },
});

type Account = typeof Account.Type;

const chooseAccount = "Choose an account to run this tool.";

const Failure = Schema.TaggedUnion({
  Text: { text: Schema.String },
  Denied: { tool: Schema.String, integration: Schema.String, account: Schema.String, label: Schema.String },
  Missing: {},
});

type Run = { readonly tool: string; readonly integration: string; readonly account: string; readonly label: string; readonly fields: typeof Inputs.Type; readonly effect: CatalogTool["effect"] | null };

const failureOf = (error: CatalogError, { tool, integration, account, label, fields, effect }: Run): typeof Failure.Type => {
  if (error._tag === "GrantDenied") return { _tag: "Denied", tool, integration, account, label };
  if (missingTool(error)) return { _tag: "Missing" };
  return { _tag: "Text", text: failureText(error, effect === "read" ? places.runRead : places.runWrite, fields.map(([key]) => key)) };
};

const ToolMessage = UiSchema.TaggedEnum({
  Edited: { index: Schema.Number, value: Schema.String },
  Read: { tools: Schema.Array(CatalogTool), accounts: Accounts },
  Failed: { failure: Schema.String },
  ChangedMenu: { open: Schema.Boolean },
  PickedAccount: { account: Schema.String },
  Submitted: {},
  Connected: { accounts: Accounts },
  Unlisted: { failure: Schema.String },
  Ran: { result: Schema.NullOr(Schema.String), failure: Schema.NullOr(Failure) },
});

const inputsOf = (fields: ReadonlyArray<Field>): typeof Inputs.Type => fields.map(({ key, value }) => [key, value] as const);

const ownOf = (accounts: typeof Accounts.Type, integration: string) => accounts.filter((held) => held.integration === integration);

class KeepDraft extends Command.Service<KeepDraft>()("ownmcp/KeepDraft", {
  args: { location: Schema.String, fields: Schema.Array(Field) },
  success: Schema.Boolean,
}) {
  static readonly layer = this.toLayer(({ location, fields }) => Effect.sync(() => (keepDraft(location, inputsOf(fields)), true)));
}

class RunTool extends Command.Service<RunTool>()("ownmcp/RunTool", {
  args: { key: Schema.String, tool: Schema.String, integration: Schema.String, account: Schema.String, label: Schema.String, fields: Inputs, input: Schema.JsonObject, effect: Schema.NullOr(CatalogTool.fields.effect), unpicked: Schema.Boolean },
  success: ToolMessage,
}) {
  static readonly layer = this.toLayer(({ key, tool, integration, account, label, fields, input, effect, unpicked }) =>
    Effect.gen(function* () {
      if (unpicked) {
        const accounts = yield* inTurnResult(listAccounts);
        if (Result.isFailure(accounts)) return ToolMessage.Unlisted({ failure: failureText(accounts.failure, places.openTool) });
        if (ownOf(accounts.success, integration).length > 1) return ToolMessage.Connected({ accounts: accounts.success });
      }
      const submission = yield* Effect.sync(() => submissionFor(key, account, fields, input, () => (effect === "write" ? crypto.randomUUID() : undefined)));
      const call = Effect.scoped(
        Effect.flatMap(engine, (client) =>
          client["catalog call"]({ tool, account: submission.account, input: submission.input, ...(submission.intentId === undefined ? {} : { intentId: submission.intentId }) }),
        ),
      );
      const outcome = yield* inTurnResult(call);
      if (Result.isFailure(outcome)) {
        yield* Effect.sync(() => failed(submission, mayHaveArrived(outcome.failure)));
        return ToolMessage.Ran({ result: null, failure: failureOf(outcome.failure, { tool, integration, account: submission.account, label, fields, effect }) });
      }
      yield* Effect.sync(() => answered(submission));
      return ToolMessage.Ran({ result: JSON.stringify(outcome.success.result, null, 2), failure: null });
    }),
  );
}

const FocusAccount = Mount.make("ownmcp/FocusAccount", {}, (run: HTMLElement) =>
  Stream.fromEventListener(run, "click").pipe(
    Stream.runForEach(() => Effect.sync(() => document.getElementById("account")?.focus({ focusVisible: true }))),
    Effect.as(Component.noop),
  ),
);

type Held = { readonly account: Account; readonly tool: CatalogTool | null; readonly accounts: typeof Accounts.Type; readonly fields: ReadonlyArray<Field> };

const accountOf = ({ account, tool, accounts: [first, ...others], fields }: Held, key: string): Account => {
  if (account._tag === "Chosen") return account;
  const open = openAccount(key, inputsOf(fields));
  if (open !== null) return Account.Preset({ selector: open });
  if (account._tag === "Asked" || (others.length > 0 && tool?.effect !== "read")) return Account.Asked();
  return account._tag === "Preset" || first === undefined ? account : Account.Preset({ selector: first.selector });
};

const selectorOf = (account: Account) => ("selector" in account ? account.selector : null);

const withFieldsOf = (fields: ReadonlyArray<Field>, tool: CatalogTool | null): ReadonlyArray<Field> =>
  tool === null ? fields : [...fields, ...fieldNames(tool).filter((key) => !fields.some((field) => field.key === key)).map((key) => ({ key, value: "" }))];

export const ToolNoDeps = Html.component({
  name: "Tool",
  props: Schema.Struct({ location: Schema.String, integration: Schema.String, name: Schema.String, inputs: Inputs }),
  model: Schema.Struct({
    fields: Schema.Array(Field),
    read: Schema.Boolean,
    tool: Schema.NullOr(CatalogTool),
    accounts: Accounts,
    account: Account,
    menuOpen: Schema.Boolean,
    running: Schema.Boolean,
    result: Schema.NullOr(Schema.String),
    failure: Schema.NullOr(Failure),
    unread: Schema.NullOr(Schema.String),
  }),
  message: ToolMessage,
}).make({
  init: ({ props }) => {
    const draft = draftOf(props.location, props.inputs);
    const selector = openAccount(submissionKey(props), draft);
    return {
      fields: draft.map(([key, value]) => ({ key, value })),
      read: false,
      tool: null,
      accounts: [],
      account: selector === null ? Account.None() : Account.Preset({ selector }),
      menuOpen: false,
      running: false,
      result: null,
      failure: null,
      unread: null,
    };
  },
  update: ($, message) => {
    const key = submissionKey($.props);
    const settle = (change: Partial<typeof $.model>) => $.evolve({ ...change, account: accountOf({ ...$.model, ...change }, key) });
    return ToolMessage.match(message, {
      Edited: ({ index, value }) => {
        const fields = $.model.fields.map((field, at) => (at === index ? { ...field, value } : field));
        return settle({ fields }).run(KeepDraft.make({ location: $.props.location, fields }).pipe(Command.asNoop));
      },
      Read: ({ tools, accounts }) => {
        const tool = tools.find((held) => held.integration === $.props.integration && held.name === $.props.name) ?? null;
        return settle({ read: true, tool, accounts: ownOf(accounts, $.props.integration), fields: withFieldsOf($.model.fields, tool), unread: null });
      },
      Failed: ({ failure }) => $.evolve({ unread: failure }),
      ChangedMenu: ({ open }) => $.evolve({ menuOpen: open }),
      PickedAccount: ({ account }) => $.evolve({ account: Account.Chosen({ selector: account }), menuOpen: false }),
      Submitted: () => {
        const { tool, running, read } = $.model;
        const account = selectorOf($.model.account);
        if (running || !read || account === null) return $;
        const run: Run = {
          tool: $.props.name,
          integration: $.props.integration,
          account,
          label: $.model.accounts.find(({ selector }) => selector === account)?.label ?? "this account",
          fields: inputsOf($.model.fields),
          effect: tool?.effect ?? null,
        };
        return Result.match(inputFor(tool, run.fields), {
          onFailure: (error) => $.evolve({ result: null, failure: failureOf(error, run) }),
          onSuccess: (input) =>
            $.evolve({ running: true, unread: null }).run(RunTool.make({ key, ...run, input, unpicked: run.effect !== "read" && $.model.account._tag === "Preset" && openAccount(key, run.fields) === null })),
        });
      },
      Connected: ({ accounts }) => settle({ running: false, accounts: ownOf(accounts, $.props.integration), result: null, failure: null }),
      Unlisted: ({ failure }) => $.evolve({ running: false, result: null, failure: null, unread: failure }),
      Ran: ({ result, failure }) => settle({ running: false, result, failure }),
    });
  },
  subscriptions: ({ props }) => [
    Subscription.make(
      `catalog ${props.location}`,
      rereading(Effect.all({ tools: listCatalog, accounts: listAccounts }), places.openTool).pipe(Stream.map((read) => ("failure" in read ? ToolMessage.Failed(read) : ToolMessage.Read(read.answer)))),
    ),
  ],
  view: (h, model) => {
    const outcome =
      model.failure !== null
        ? h.p.attr("role", "alert").class("text-destructive min-w-0 grow text-sm").children(
            ...Failure.match(model.failure, {
              Text: ({ text }) => [text],
              Missing: () => [`${missingText} `, h.a.class("whitespace-nowrap underline underline-offset-4").attr("href", AppRoute.Access.href()).children(`Check ${desktopCopy.title}`)],
              Denied: ({ tool, integration, account, label }) => [
                `${desktopCopy.denied(tool, label)} `,
                h.a.class("whitespace-nowrap underline underline-offset-4").attr("href", integrationHref(desktop, { slug: integration, selector: account })).children(desktopCopy.change),
              ],
            }),
          )
        : model.result !== null
          ? h.pre.attr("data-slot", "tool-result").class("bg-background min-w-0 grow overflow-x-auto rounded-[10px] border p-4 font-mono text-sm leading-5 whitespace-pre-wrap break-words").children(model.result)
          : null;
    const listed = model.accounts.map(({ selector, label }) => ({ value: selector, label }));
    const asked = model.account._tag === "Asked";
    const account = selectorOf(model.account);
    const items = account === null || listed.some(({ value }) => value === account) ? listed : [...listed, { value: account, label: account }];
    const form = h.form
      .class("flex flex-col gap-4")
      .on("submit", () => ToolMessage.Submitted())
      .children(
        h.div.key("account").class("flex flex-col gap-2").children(
          Label(h).attr("for", "account").children("Account"),
          Select(h, {
            key: "account",
            props: { open: model.menuOpen, items, value: account, placeholder: asked ? "Choose an account" : undefined, id: "account", disabled: model.running },
            label: "Account",
            onOpenChange: (open) => ToolMessage.ChangedMenu({ open }),
            onPick: (account) => ToolMessage.PickedAccount({ account }),
            class: "w-full",
          }),
        ),
        ...model.fields.map((field, index) =>
          h.div.key(String(index)).class("flex flex-col gap-2").children(
            Label(h).attr("for", `input-${index}`).children(field.key),
            Input(h, { props: { value: field.value }, onUpdate: ({ value }) => ToolMessage.Edited({ index, value }) }).attrs({ id: `input-${index}`, name: field.key }),
          ),
        ),
        h.div.key("run").class("flex flex-col items-start gap-2").children(
          (asked ? h.div.onMount(FocusAccount()) : h.div).children(
            Button(h, { props: { type: "submit", disabled: model.running || !model.read || account === null, focusableWhenDisabled: asked } })
              .attr("aria-describedby", asked ? "run-reason" : undefined)
              .children(Icon(h, PlayIcon), "Run"),
          ),
          asked ? h.p.attr("id", "run-reason").class("text-muted-foreground text-sm").children(chooseAccount) : null,
        ),
      );
    return h.div.class("@container").children(
      h.div.class("flex flex-col gap-6 @2xl:flex-row @2xl:items-start").children(
        h.div.class("flex w-full max-w-md flex-col gap-6 @2xl:w-75 @2xl:shrink-0").children(
          h.p.class("text-muted-foreground text-sm").children(h.props.integration),
          form,
          model.unread === null ? null : h.p.attr("role", "alert").class("text-destructive text-sm").children(model.unread),
        ),
        outcome,
      ),
    );
  },
});

export const Tool = ToolNoDeps.pipe(Component.provide([KeepDraft.layer, RunTool.layer]));
