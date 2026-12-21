import type { CatalogError } from "@ownmcp/contracts/errors";
import { AccountList } from "@ownmcp/contracts/grant";
import { Effect, Result, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { answered, draftOf, keepDraft, openAccount, submissionFor } from "$lib/drafts.ts";
import { engine } from "$lib/shell.ts";
import { desktop, integrationHref, listAccounts } from "../access/contract.ts";
import { desktopCopy } from "../access/copy.ts";
import { CatalogTool, failureText, fieldNames, inputFor, listCatalog } from "../catalog.ts";
import { PlayIcon } from "../icons.ts";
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

const Failure = Schema.TaggedUnion({
  Text: { text: Schema.String },
  Denied: { tool: Schema.String, integration: Schema.String, account: Schema.String },
});

type Run = { readonly tool: string; readonly integration: string; readonly account: string };

const failureOf = (error: CatalogError, run: Run): typeof Failure.Type =>
  error._tag === "GrantDenied" ? { _tag: "Denied", ...run } : { _tag: "Text", text: failureText(error) };

const ToolMessage = UiSchema.TaggedEnum({
  Edited: { index: Schema.Number, value: Schema.String },
  Read: { tools: Schema.Array(CatalogTool), accounts: Accounts },
  Failed: { failure: Schema.String },
  ChangedMenu: { open: Schema.Boolean },
  PickedAccount: { account: Schema.String },
  Submitted: {},
  Ran: { result: Schema.NullOr(Schema.String), failure: Schema.NullOr(Failure) },
});

class KeepDraft extends Command.Service<KeepDraft>()("ownmcp/KeepDraft", {
  args: { location: Schema.String, fields: Schema.Array(Field) },
  success: Schema.Boolean,
}) {
  static readonly layer = this.toLayer(({ location, fields }) => Effect.sync(() => (keepDraft(location, fields.map(({ key, value }) => [key, value] as const)), true)));
}

class RunTool extends Command.Service<RunTool>()("ownmcp/RunTool", {
  args: { key: Schema.String, tool: Schema.String, integration: Schema.String, account: Schema.String, fields: Inputs, input: Schema.JsonObject, write: Schema.Boolean },
  success: ToolMessage,
}) {
  static readonly layer = this.toLayer(({ key, tool, integration, account, fields, input, write }) =>
    Effect.gen(function* () {
      const submission = yield* Effect.sync(() => submissionFor(key, account, fields, input, () => (write ? crypto.randomUUID() : undefined)));
      const call = Effect.scoped(
        Effect.flatMap(engine, (client) =>
          client["catalog call"]({ tool, account: submission.account, input: submission.input, ...(submission.intentId === undefined ? {} : { intentId: submission.intentId }) }),
        ),
      );
      const outcome = yield* inTurnResult(call);
      if (Result.isFailure(outcome)) return ToolMessage.Ran({ result: null, failure: failureOf(outcome.failure, { tool, integration, account: submission.account }) });
      yield* Effect.sync(() => answered(submission));
      return ToolMessage.Ran({ result: JSON.stringify(outcome.success.result, null, 2), failure: null });
    }),
  );
}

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
    account: Schema.NullOr(Schema.String),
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
    return {
      fields: draft.map(([key, value]) => ({ key, value })),
      read: false,
      tool: null,
      accounts: [],
      account: openAccount(submissionKey(props), draft),
      menuOpen: false,
      running: false,
      result: null,
      failure: null,
      unread: null,
    };
  },
  update: ($, message) =>
    ToolMessage.match(message, {
      Edited: ({ index, value }) => {
        const fields = $.model.fields.map((field, at) => (at === index ? { ...field, value } : field));
        return $.evolve({ fields }).run(KeepDraft.make({ location: $.props.location, fields }).pipe(Command.asNoop));
      },
      Read: ({ tools, accounts }) => {
        const tool = tools.find((held) => held.integration === $.props.integration && held.name === $.props.name) ?? null;
        const own = accounts.filter((held) => held.integration === $.props.integration);
        const account = $.model.account ?? own[0]?.selector ?? null;
        return $.evolve({ read: true, tool, accounts: own, account, fields: withFieldsOf($.model.fields, tool), unread: null });
      },
      Failed: ({ failure }) => $.evolve({ unread: failure }),
      ChangedMenu: ({ open }) => $.evolve({ menuOpen: open }),
      PickedAccount: ({ account }) => $.evolve({ account, menuOpen: false }),
      Submitted: () => {
        const { account, tool, running, read } = $.model;
        if (running || !read || account === null) return $;
        const fields = $.model.fields.map(({ key, value }) => [key, value] as const);
        return Result.match(inputFor(tool, fields), {
          onFailure: (error) => $.evolve({ result: null, failure: failureOf(error, { tool: $.props.name, integration: $.props.integration, account }) }),
          onSuccess: (input) => $.evolve({ running: true }).run(RunTool.make({ key: submissionKey($.props), tool: $.props.name, integration: $.props.integration, account, fields, input, write: tool?.effect === "write" })),
        });
      },
      Ran: ({ result, failure }) => $.evolve({ running: false, result, failure }),
    }),
  subscriptions: ({ props }) => [
    Subscription.make(
      `catalog ${props.location}`,
      rereading(Effect.all({ tools: listCatalog, accounts: listAccounts })).pipe(Stream.map((read) => ("failure" in read ? ToolMessage.Failed(read) : ToolMessage.Read(read.answer)))),
    ),
  ],
  view: (h, model) => {
    const outcome =
      model.failure !== null
        ? h.p.attr("role", "alert").class("text-destructive min-w-0 grow text-sm").children(
            ...Failure.match(model.failure, {
              Text: ({ text }) => [text],
              Denied: ({ tool, integration, account }) => [
                `${desktopCopy.denied(tool, account)} `,
                h.a.class("whitespace-nowrap underline underline-offset-4").attr("href", integrationHref(desktop, { slug: integration, selector: account })).children(desktopCopy.change),
              ],
            }),
          )
        : model.result !== null
          ? h.pre.attr("data-slot", "tool-result").class("bg-background min-w-0 grow overflow-x-auto rounded-[10px] border p-4 font-mono text-sm leading-5 whitespace-pre-wrap break-words").children(model.result)
          : null;
    const listed = model.accounts.map(({ selector, label }) => ({ value: selector, label }));
    const items = model.account === null || listed.some(({ value }) => value === model.account) ? listed : [...listed, { value: model.account, label: model.account }];
    const form = h.form
      .class("flex flex-col gap-4")
      .on("submit", () => ToolMessage.Submitted())
      .children(
        h.div.key("account").class("flex flex-col gap-2").children(
          Label(h).attr("for", "account").children("Account"),
          Select(h, {
            key: "account",
            props: { open: model.menuOpen, items, value: model.account, id: "account", disabled: model.running },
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
        Button(h, { class: "self-start", props: { type: "submit", disabled: model.running || !model.read || model.account === null } }).children(Icon(h, PlayIcon), "Run"),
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
