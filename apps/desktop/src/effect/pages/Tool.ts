import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { AccountList } from "@ownmcp.dev/contracts/grant";
import { Receipt } from "@ownmcp.dev/core/tool";
import { Effect, Result, Schema, Stream } from "effect";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { answered, arrived, changeOf, draftOf, failed, heldSubmission, keepDraft, keepSubmission, newSubmission, openAccount, resubmitted, type Submission } from "$lib/drafts.ts";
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
import { besideData, failureLine, quietLine } from "./lines.ts";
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

const doAgain = "Do this again";

const sentences = {
  arrived: "Your change arrived on the site, so nothing more is needed. OwnMCP has no result to show for this run.",
  unknown: `OwnMCP cannot tell whether your change arrived on the site. Check there first, and select "${doAgain}" only if it is missing.`,
} as const;

const Outcome = UiSchema.TaggedEnum({
  Result: { text: Schema.String },
  Failure: { text: Schema.String },
  Denied: { tool: Schema.String, integration: Schema.String, account: Schema.String, label: Schema.String },
  Missing: {},
  Repeatable: { sentence: Schema.Literals(["arrived", "unknown"]), change: Schema.String },
});

type Outcome = typeof Outcome.Type;

const OutcomeRef = Html.ref("Tool.outcome", "div");

const doAgainId = "do-again";

type Run = { readonly tool: string; readonly integration: string; readonly account: string; readonly label: string; readonly fields: typeof Inputs.Type };

const failureOf = (error: CatalogError, { tool, integration, account, label, fields }: Run): Outcome => {
  if (error._tag === "GrantDenied") return Outcome.Denied({ tool, integration, account, label });
  if (missingTool(error)) return Outcome.Missing();
  return Outcome.Failure({ text: failureText(error, places.runTool, fields.map(([key]) => key)) });
};

const isReceipt = Schema.is(Receipt);

const ToolMessage = UiSchema.TaggedEnum({
  Edited: { index: Schema.Number, value: Schema.String },
  Read: { tools: Schema.Array(CatalogTool), accounts: Accounts },
  Failed: { failure: Schema.NullOr(Schema.String) },
  ChangedMenu: { open: Schema.Boolean },
  PickedAccount: { account: Schema.String },
  Submitted: {},
  Repeated: {},
  Connected: { accounts: Accounts },
  Unlisted: { failure: Schema.String },
  Ran: { outcome: Outcome, focused: Schema.Boolean },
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
  args: { key: Schema.String, tool: Schema.String, integration: Schema.String, account: Schema.String, label: Schema.String, fields: Inputs, input: Schema.JsonObject, write: Schema.Boolean, unpicked: Schema.Boolean, again: Schema.Boolean },
  success: ToolMessage,
}) {
  static readonly layer = this.toLayer(({ key, input, write, unpicked, again, ...run }) => {
    const { tool, integration, account, fields } = run;
    const repeatable = (sentence: keyof typeof sentences) => Outcome.Repeatable({ sentence, change: changeOf(key, account, fields) });
    const ran = (outcome: Outcome) => ToolMessage.Ran({ outcome, focused: document.activeElement?.id === doAgainId });
    const ask = (submission: Submission) => {
      const { intentId } = submission;
      const call = Effect.scoped(
        Effect.flatMap(engine, (client) => {
          keepSubmission(submission);
          return client["catalog call"]({ tool, account, input: submission.input, ...(intentId === undefined ? {} : { intentId }) });
        }),
      );
      return Effect.map(
        inTurnResult(call),
        Result.match({
          onFailure: (error): Result.Result<Outcome | null, CatalogError> => {
            if (error._tag !== "AttemptRejected") return Result.fail(error);
            answered(submission);
            return Result.succeed(null);
          },
          onSuccess: ({ result, attemptId }) => {
            if (intentId !== undefined && attemptId === undefined && isReceipt(result)) {
              arrived(submission);
              return Result.succeed(repeatable("arrived"));
            }
            answered(submission);
            return Result.succeed(Outcome.Result({ text: JSON.stringify(result, null, 2) }));
          },
        }),
      );
    };
    const send = (submission: Submission) =>
      Effect.gen(function* () {
        const first = yield* ask(submission);
        if (Result.isSuccess(first)) return first.success;
        const failure = failureOf(first.failure, run);
        const unclear = submission.intentId !== undefined && mayHaveArrived(first.failure);
        const last = unclear ? yield* ask(submission) : first;
        if (Result.isSuccess(last)) return last.success ?? failure;
        failed(submission, unclear);
        const kept = heldSubmission(key, account, fields, input);
        return unclear && kept !== null && kept.state !== "refused" ? repeatable("unknown") : failure;
      });
    return Effect.gen(function* () {
      const held = heldSubmission(key, account, fields, input);
      const refused = held?.state === "refused";
      const retry = held === null || again ? Effect.succeed(null) : send(resubmitted(held));
      const known = refused ? null : yield* retry;
      if (known !== null) return ran(known);
      if (unpicked) {
        const accounts = yield* inTurnResult(listAccounts);
        if (Result.isFailure(accounts)) return ToolMessage.Unlisted({ failure: failureText(accounts.failure, places.openTool) });
        if (ownOf(accounts.success, integration).length > 1) return ToolMessage.Connected({ accounts: accounts.success });
      }
      const retried = refused ? yield* retry : null;
      if (retried !== null) return ran(retried);
      const sent = yield* send(newSubmission(key, account, fields, input, write || held !== null ? crypto.randomUUID() : undefined));
      return ran(sent ?? failureOf({ _tag: "AttemptRejected" }, run));
    });
  });
}

const FocusAccount = Mount.make("ownmcp/FocusAccount", {}, (run: HTMLElement) =>
  Stream.fromEventListener(run, "click").pipe(
    Stream.runForEach(() => Effect.sync(() => document.getElementById("account")?.focus({ focusVisible: true }))),
    Effect.as(Component.noop),
  ),
);

const pressedOnce = `form :not(textarea), #${doAgainId}`;

const droppedRepeats = Stream.callback<never>(() => {
  const drop = (event: KeyboardEvent) => {
    if (!event.repeat || event.key !== "Enter" || !(event.target instanceof Element) || !event.target.matches(pressedOnce)) return;
    event.preventDefault();
    event.stopPropagation();
  };
  return Effect.acquireRelease(
    Effect.sync(() => window.addEventListener("keydown", drop, true)),
    () => Effect.sync(() => window.removeEventListener("keydown", drop, true)),
  );
});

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
  props: Schema.Struct({ location: Schema.String, integration: Schema.String, name: Schema.String, inputs: Inputs, waiting: Schema.NullOr(Schema.String) }),
  model: Schema.Struct({
    fields: Schema.Array(Field),
    read: Schema.Boolean,
    tool: Schema.NullOr(CatalogTool),
    accounts: Accounts,
    account: Account,
    menuOpen: Schema.Boolean,
    running: Schema.Boolean,
    outcome: Schema.NullOr(Outcome),
    unread: Schema.NullOr(Schema.String),
    unlisted: Schema.NullOr(Schema.String),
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
      outcome: null,
      unread: null,
      unlisted: null,
    };
  },
  update: ($, message) => {
    const key = submissionKey($.props);
    const settle = (change: Partial<typeof $.model>) => {
      const next = { ...$.model, ...change };
      const account = accountOf(next, key);
      const selector = selectorOf(account);
      const shown = selector === null ? null : changeOf(key, selector, inputsOf(next.fields));
      const outcome = next.outcome?._tag === "Repeatable" && next.outcome.change !== shown ? null : next.outcome;
      return $.evolve({ ...change, account, outcome });
    };
    const show = (outcome: Outcome, focused: boolean) => {
      const shown = settle({ running: false, outcome });
      return focused && outcome._tag !== "Repeatable" ? shown.run(HtmlCommand.Focus.make({ ref: OutcomeRef }).pipe(Command.asNoop)) : shown;
    };
    const start = (again: boolean) => {
      const { tool, running, read } = $.model;
      const account = selectorOf($.model.account);
      if (running || !read || account === null) return $;
      const run: Run = {
        tool: $.props.name,
        integration: $.props.integration,
        account,
        label: $.model.accounts.find(({ selector }) => selector === account)?.label ?? "this account",
        fields: inputsOf($.model.fields),
      };
      return Result.match(inputFor(tool, run.fields), {
        onFailure: (error) => {
          const held = again ? null : heldSubmission(key, account, run.fields, {});
          const open = held !== null && held.state !== "refused";
          return show(open ? Outcome.Repeatable({ sentence: "unknown", change: changeOf(key, account, run.fields) }) : failureOf(error, run), again);
        },
        onSuccess: (input) =>
          $.evolve({ running: true, unread: null, unlisted: null }).run(
            RunTool.make({
              key,
              ...run,
              input,
              write: tool?.effect === "write",
              unpicked: !again && tool?.effect !== "read" && $.model.account._tag === "Preset",
              again,
            }),
          ),
      });
    };
    return ToolMessage.match(message, {
      Edited: ({ index, value }) => {
        const fields = $.model.fields.map((field, at) => (at === index ? { ...field, value } : field));
        return settle({ fields }).run(KeepDraft.make({ location: $.props.location, fields }).pipe(Command.asNoop));
      },
      Read: ({ tools, accounts }) => {
        const tool = tools.find((held) => held.integration === $.props.integration && held.name === $.props.name) ?? null;
        return settle({ read: true, tool, accounts: ownOf(accounts, $.props.integration), fields: withFieldsOf($.model.fields, tool), unread: null, unlisted: null });
      },
      Failed: ({ failure }) => $.evolve({ unread: failure }),
      ChangedMenu: ({ open }) => $.evolve({ menuOpen: open }),
      PickedAccount: ({ account }) => settle({ account: Account.Chosen({ selector: account }), menuOpen: false }),
      Submitted: () => start(false),
      Repeated: () => start(true),
      Connected: ({ accounts }) => settle({ running: false, accounts: ownOf(accounts, $.props.integration), outcome: null }),
      Unlisted: ({ failure }) => $.evolve({ running: false, outcome: null, unlisted: failure }),
      Ran: ({ outcome, focused }) => show(outcome, focused),
    });
  },
  subscriptions: ({ props }) => [
    Subscription.make("dropped repeats", droppedRepeats),
    Subscription.make(
      `catalog ${props.location}`,
      rereading(Effect.all({ tools: listCatalog, accounts: listAccounts }), places.openTool).pipe(Stream.map((read) => ("failure" in read ? ToolMessage.Failed(read) : ToolMessage.Read(read.answer)))),
    ),
  ],
  view: (h, model) => {
    const alert = h.p.attr("role", "alert").class("text-sm");
    const failure = alert.class("text-destructive");
    const outcome =
      model.outcome === null
        ? null
        : h.div.ref(OutcomeRef).attr("tabindex", "-1").class("min-w-0 grow outline-none").children(
            Outcome.match(model.outcome, {
              Result: ({ text }) => h.pre.attr("data-slot", "tool-result").class("bg-background overflow-x-auto rounded-[10px] border p-4 font-mono text-sm leading-5 whitespace-pre-wrap break-words").children(text),
              Failure: ({ text }) => failure.children(text),
              Missing: () => failure.children(`${missingText} `, h.a.class("whitespace-nowrap underline underline-offset-4").attr("href", AppRoute.Access.href()).children(`Check ${desktopCopy.title}`)),
              Denied: ({ tool, integration, account, label }) =>
                failure.children(
                  `${desktopCopy.denied(tool, label)} `,
                  h.a.class("whitespace-nowrap underline underline-offset-4").attr("href", integrationHref(desktop, { slug: integration, selector: account })).children(desktopCopy.change),
                ),
              Repeatable: ({ sentence }) =>
                h.div.class("flex flex-col items-start gap-3").children(
                  alert.children(sentences[sentence]),
                  Button(h, { variant: "outline", props: { disabled: model.running, focusableWhenDisabled: true }, onPress: ToolMessage.Repeated() }).attr("id", doAgainId).children(doAgain),
                ),
            }),
          );
    const listed = model.accounts.map(({ selector, label }) => ({ value: selector, label }));
    const asked = model.account._tag === "Asked";
    const waiting = model.read ? null : h.props.waiting;
    const unread = model.unlisted ?? model.unread;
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
            props: { open: model.menuOpen, items, value: account, placeholder: asked ? "Choose an account" : undefined, id: "account", disabled: model.running || !model.read },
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
            Button(h, { props: { type: "submit", disabled: model.running || !model.read || account === null, focusableWhenDisabled: asked || model.running } })
              .attr("aria-describedby", asked ? "run-reason" : undefined)
              .children(Icon(h, PlayIcon), "Run"),
          ),
          asked ? h.p.attr("id", "run-reason").class("text-muted-foreground text-sm").children(chooseAccount) : waiting === null ? null : quietLine(h, waiting),
        ),
      );
    return h.div.class("@container").children(
      h.div.class("flex flex-col gap-6 @2xl:flex-row @2xl:items-start").children(
        h.div.class("flex w-full max-w-md flex-col gap-6 @2xl:w-75 @2xl:shrink-0").children(
          h.p.class("text-muted-foreground text-sm").children(h.props.integration),
          form,
          unread === null || waiting !== null ? null : failureLine(h, model.read ? besideData(unread) : unread),
        ),
        outcome,
      ),
    );
  },
});

export const Tool = ToolNoDeps.pipe(Component.provide([KeepDraft.layer, RunTool.layer]));
