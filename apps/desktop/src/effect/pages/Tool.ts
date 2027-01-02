import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { AccountList } from "@ownmcp.dev/contracts/grant";
import { DateTime, Effect, Result, Schedule, Schema, Stream } from "effect";
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { changeOf, draftOf, heldSubmission, keepDraft, openAccount } from "$lib/drafts.ts";
import { desktop, integrationHref, listAccounts } from "../access/contract.ts";
import { desktopCopy } from "../access/copy.ts";
import { reaches } from "../accounts.ts";
import { untilArmed } from "../assistant-dialog.ts";
import { CatalogTool, failureText, fieldNames, inputFor, listCatalog, missingText, missingTool, places, timeOf } from "../catalog.ts";
import { PlayIcon } from "../icons.ts";
import { AppRoute } from "../routes.ts";
import { type Change, type Ending, Knowledge, lookAgain, repeat, resume, Shown, submit, Told } from "../tool-run.ts";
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

const unclear = "OwnMCP cannot tell whether your change arrived on the site. Check there first";

const minute = 60_000;

const lookFirst = `${unclear}, and select "${doAgain}" only if it is missing.`;

const sentences = {
  arrived: "Your change arrived on the site, so nothing more is needed. OwnMCP has no result to show for this run.",
  sent: failureText({ _tag: "AttemptHeld", attempt: "", reason: "sent" }, places.runTool),
  unknown: lookFirst,
  copyUnknown: lookFirst,
  pending: `${unclear}.`,
} satisfies { readonly [K in typeof Knowledge.Type]: string };

const waitsUntil = (until: number) => `${unclear}. If it is missing, you can do this again from ${timeOf(DateTime.makeUnsafe(Math.ceil(until / minute) * minute))}.`;

const Outcome = UiSchema.TaggedEnum({
  Result: { text: Schema.String },
  Failure: { text: Schema.String },
  Denied: { tool: Schema.String, integration: Schema.String, account: Schema.String, label: Schema.String },
  Missing: {},
  Repeatable: { ...Told.fields, reason: Schema.NullOr(Schema.String), change: Schema.String, armed: Schema.Boolean },
});

type Outcome = typeof Outcome.Type;

const OutcomeRef = Html.ref("Tool.outcome", "div");

const doAgainId = "do-again";

const hasButton = (outcome: Outcome) => outcome._tag === "Repeatable" && outcome.knowledge !== "pending" && outcome.until === null;

type Run = { readonly tool: string; readonly integration: string; readonly account: string; readonly label: string; readonly fields: typeof Inputs.Type };

const failureOf = (error: CatalogError, { tool, integration, account, label, fields }: Run): Outcome => {
  if (error._tag === "GrantDenied") return Outcome.Denied({ tool, integration, account, label });
  if (missingTool(error)) return Outcome.Missing();
  return Outcome.Failure({ text: failureText(error, places.runTool, fields.map(([key]) => key)) });
};

const outcomeOf = (ending: Ending, run: Run, change: string, armed: boolean): Outcome => {
  if (ending._tag === "Refused") {
    const failure = failureOf(ending.error, run);
    return ending.again === null || failure._tag !== "Failure" ? failure : Outcome.Repeatable({ ...ending.again, until: null, reason: failure.text, change, armed });
  }
  if (ending._tag === "Answered") return Outcome.Result({ text: JSON.stringify(ending.result, null, 2) });
  return Outcome.Repeatable({ ...ending.told, reason: null, change, armed });
};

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
  Looked: { told: Told },
  Due: {},
  Armed: {},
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
  args: { key: Schema.String, tool: Schema.String, integration: Schema.String, account: Schema.String, label: Schema.String, fields: Inputs, input: Schema.JsonObject, write: Schema.Boolean, unpicked: Schema.Boolean, again: Schema.NullOr(Shown) },
  success: ToolMessage,
}) {
  static readonly layer = this.toLayer(({ key, input, write, unpicked, again, ...run }) => {
    const { tool, integration, account, fields } = run;
    const change: Change = { key, tool, account, fields, input };
    const ran = (ending: Ending) =>
      ToolMessage.Ran({ outcome: outcomeOf(ending, run, changeOf(key, account, fields), again === null), focused: document.activeElement?.id === doAgainId });
    return Effect.gen(function* () {
      if (again !== null) return ran(yield* repeat(change, again));
      const held = heldSubmission(key, account, fields, input);
      const refused = held?.state === "refused";
      const retry = held === null ? Effect.succeed(null) : resume(change, held);
      const known = refused ? null : yield* retry;
      if (known !== null) return ran(known);
      if (unpicked) {
        const accounts = yield* inTurnResult(listAccounts);
        if (Result.isFailure(accounts)) return ToolMessage.Unlisted({ failure: failureText(accounts.failure, places.openTool) });
        if (ownOf(accounts.success, integration).length > 1) return ToolMessage.Connected({ accounts: accounts.success });
      }
      const retried = refused ? yield* retry : null;
      return ran(retried ?? (yield* submit(change, write || held !== null)));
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

const followed = (shown: Extract<Outcome, { readonly _tag: "Repeatable" }>, change: Change) => [
  ...(shown.armed ? [] : [Subscription.make("arm", Stream.fromEffect(Effect.as(Effect.sleep(untilArmed), ToolMessage.Armed())))]),
  ...(shown.until === null ? [] : [Subscription.make(`until ${shown.until}`, Stream.fromEffect(Effect.as(reaches(shown.until), ToolMessage.Due())))]),
  ...(shown.knowledge === "pending"
    ? [Subscription.make(`pending ${shown.change}`, Stream.fromEffect(Effect.andThen(Effect.sleep("5 seconds"), lookAgain(change))).pipe(Stream.repeat(Schedule.forever), Stream.map((told) => ToolMessage.Looked({ told }))))]
    : []),
];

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
      return focused && !hasButton(outcome) ? shown.run(HtmlCommand.Focus.make({ ref: OutcomeRef }).pipe(Command.asNoop)) : shown;
    };
    const shown = $.model.outcome?._tag === "Repeatable" ? $.model.outcome : null;
    const start = (again: typeof Shown.Type | null) => {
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
          const held = again === null ? heldSubmission(key, account, run.fields, {}) : null;
          const open = held !== null && held.state !== "refused";
          const unknown = Outcome.Repeatable({ knowledge: "unknown", attempt: held?.attempt ?? null, until: null, reason: null, change: changeOf(key, account, run.fields), armed: true });
          return show(open ? unknown : failureOf(error, run), again !== null);
        },
        onSuccess: (input) =>
          $.evolve({ running: true, unread: null, unlisted: null }).run(
            RunTool.make({
              key,
              ...run,
              input,
              write: tool?.effect === "write",
              unpicked: again === null && tool?.effect !== "read" && $.model.account._tag === "Preset",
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
      Submitted: () => start(null),
      Repeated: () => (shown === null || !shown.armed ? $ : start({ attempt: shown.attempt, knowledge: shown.knowledge })),
      Connected: ({ accounts }) => settle({ running: false, accounts: ownOf(accounts, $.props.integration), outcome: null }),
      Unlisted: ({ failure }) => $.evolve({ running: false, outcome: null, unlisted: failure }),
      Ran: ({ outcome, focused }) => show(outcome, focused),
      Looked: ({ told }) => ($.model.running || shown?.knowledge !== "pending" ? $ : $.evolve({ outcome: Outcome.Repeatable({ ...shown, ...told }) })),
      Due: () => (shown === null ? $ : $.evolve({ outcome: Outcome.Repeatable({ ...shown, until: null }) })),
      Armed: () => (shown === null ? $ : $.evolve({ outcome: Outcome.Repeatable({ ...shown, armed: true }) })),
    });
  },
  subscriptions: ({ props, model: { outcome, account, fields } }) => [
    ...(outcome?._tag === "Repeatable" ? followed(outcome, { key: submissionKey(props), tool: props.name, account: selectorOf(account) ?? "", fields: inputsOf(fields), input: {} }) : []),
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
              Repeatable: (shown) =>
                h.div.class("flex flex-col items-start gap-3").children(
                  shown.reason === null ? alert.children(shown.until === null ? sentences[shown.knowledge] : waitsUntil(shown.until)) : failure.children(shown.reason),
                  hasButton(shown)
                    ? Button(h, { variant: "outline", props: { disabled: model.running || !shown.armed, focusableWhenDisabled: true }, onPress: ToolMessage.Repeated() }).attr("id", doAgainId).children(doAgain)
                    : null,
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
