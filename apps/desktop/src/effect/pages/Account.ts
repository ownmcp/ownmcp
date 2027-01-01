import { FilesChoice, FolderOpened } from "@ownmcp.dev/contracts/account-data";
import { AccountList, AccountState } from "@ownmcp.dev/contracts/grant";
import { needsPerson, needWords } from "@ownmcp.dev/contracts/need";
import { Bytes, CheckedStore } from "@ownmcp.dev/contracts/storage";
import { Effect, Result, Schema, Stream } from "effect";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";
import { firstTurn, Turn } from "$lib/turn.ts";
import { changeAccount, Site } from "../access/contract.ts";
import { accountCopy, changing } from "../account-copy.ts";
import { inUse, LackBadge, nextSteps, removable, type ShownState, StateBadge, unmet } from "../account-state.ts";
import { known as knowns, note, now, readAccounts, readAgain } from "../accounts.ts";
import { untilArmed } from "../assistant-dialog.ts";
import { failureText, places } from "../catalog.ts";
import { connectCopy, endTitle, rowText, stepWord } from "../connect-copy.ts";
import { accountLack, canTryAgain, isRunning, Known, signInFor, Target } from "../connecting.ts";
import { CopyButton, CopyText } from "../copy.ts";
import { DataParts, DeletionContent, DeletionRow, engineDeletes, entriesFor, Entry, Offer, seenIn, stepIn, stoppedLine, tells, withActivity } from "../deletion.ts";
import { choiceFor, heldIn, HeldContent, holdsFiles, isUndecided, namesFiles, storedChoice, turnsToDelete, uncheckedText } from "../deletion-files.ts";
import { DeleteData, Deletion, deletionOf, filesOf, FilesRead, FolderNote, hasRecordings, OpenFolder, readFiles, storedBytes } from "../deletion-run.ts";
import { Halted, halted } from "../halts.ts";
import { followHalt } from "../halts-run.ts";
import { Hint } from "../hint.ts";
import { AtSignIcon } from "../icons.ts";
import { lackWords, noteOf } from "../integration-copy.ts";
import { type Lack, siteIn } from "../integration-state.ts";
import { Limits } from "../limits.ts";
import { Logo } from "../logo.ts";
import { panel, row, status, texts } from "../panel.ts";
import { RemovalContent } from "../removal.ts";
import { AppRoute } from "../routes.ts";
import { AskSignIn, CheckIntegrations, CopyNewestLink, DismissSignIn, namedIn, openers, ShowSignIn, StartSignIn } from "../sign-in.ts";
import { StoresNotice } from "../stores-notice.ts";
import { sharedStores } from "../stores-run.ts";
import { accountsOpen, areOpen, explainsList, hiddenOf, limitsOpen } from "../stores.ts";
import { Times } from "../times.ts";
import { Button, buttonVariants } from "../ui/button.ts";
import { Dialog, type DialogParts } from "../ui/dialog.ts";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty.ts";
import { Icon } from "../ui/icon.ts";
import { XIcon } from "../ui/icons.ts";
import { Switch } from "../ui/switch.ts";
import { cn } from "../ui/utils.ts";
import { WayButtons, waysOf } from "../ways.ts";
import { unreadText, waitingOrFailure } from "./lines.ts";

const Found = Schema.Struct({ account: Schema.NullOr(AccountList.fields.accounts.value), site: Schema.NullOr(Site), asked: Turn });

type Found = typeof Found.Type;

const Part = Schema.NullOr(Schema.String);

const Change = Schema.Literals(["resume", "pause", "disconnect"]);

const AccountMessage = UiSchema.TaggedEnum({
  Read: { found: Found, known: Known, focused: Part },
  Failed: { failure: Schema.NullOr(Schema.String), known: Known },
  Toggled: { on: Schema.Boolean },
  ClickedRemove: {},
  ClickedDelete: { entry: Entry, files: FilesChoice },
  ToggledKeep: { keeps: Schema.Boolean },
  ClickedFiles: {},
  ClickedLeave: {},
  ClickedAnyway: {},
  ClickedOpenFolder: {},
  OpenedFolder: { result: FolderOpened.fields.result },
  ReadFiles: { files: Schema.NullOr(FilesRead), focused: Part },
  Armed: {},
  ClickedAgain: {},
  ReadForAgain: { found: Schema.NullOr(Found), files: FilesRead, known: Known, focused: Part },
  ChangedDeletion: { deletion: Schema.NullOr(Deletion), focused: Part },
  Recorded: { recordings: Schema.NullOr(Schema.Boolean) },
  Sized: { bytes: Schema.NullOr(Bytes) },
  Dismissed: {},
  Waited: {},
  Changed: { change: Change, state: Schema.NullOr(AccountState), failure: Schema.NullOr(Schema.String), found: Schema.NullOr(Found), focused: Part },
  ClickedSignIn: { target: Target },
  ClickedContinue: { target: Target },
  ClickedTryAgain: { target: Target },
  ClickedDismiss: { target: Target },
  ClickedCopy: {},
  Copied: { done: Schema.Boolean },
  ClickedCheck: {},
  ClickedCopyLink: {},
  CopiedLink: { done: Schema.Boolean },
  Focused: {},
  SawHalts: { halted: Halted },
  SawStores: { stores: Schema.NullOr(Schema.Array(CheckedStore)), focused: Part },
});

const AccountEvents = UiSchema.TaggedEnum({
  Named: { label: Schema.NullOr(Schema.String), offers: Schema.Array(Offer), renews: Schema.NullOr(Target) },
  Asked: { entry: Entry },
  Dismissed: {},
});

const Model = Schema.Struct({
  found: Schema.NullOr(Found),
  known: Schema.NullOr(Known),
  unread: Schema.NullOr(Schema.String),
  refusal: Schema.NullOr(Schema.Struct({ change: Change, text: Schema.String })),
  pending: Schema.NullOr(Change),
  late: Schema.Boolean,
  deletion: Schema.NullOr(Deletion),
  bytes: Schema.NullOr(Bytes),
  recordings: Schema.NullOr(Schema.Boolean),
  files: FilesRead,
  keeps: Schema.Boolean,
  folder: FolderNote,
  shows: Schema.Boolean,
  leaves: Schema.Boolean,
  armed: Schema.Boolean,
  unchecked: Schema.Boolean,
  copied: Schema.NullOr(Schema.Boolean),
  linked: Schema.NullOr(Schema.Boolean),
  stores: Schema.NullOr(Schema.Array(CheckedStore)),
  halted: Halted,
});

type Model = typeof Model.Type;

const foundIn = (known: Known, selector: string): Found | null => {
  const { accounts, asked } = known;
  if (accounts === null) return null;
  const account = accounts.find((held) => held.selector === selector) ?? null;
  const site = account === null ? null : siteIn(known, account.integration);
  return { account, site: site === null ? null : { label: site.label, logo: site.logo }, asked };
};

const messageOf = (known: Known, selector: string) => {
  if (known.unread !== null) return AccountMessage.Failed({ failure: unreadText(known.unread, places.account), known });
  const found = foundIn(known, selector);
  return found === null ? AccountMessage.Failed({ failure: null, known }) : AccountMessage.Read({ found, known, focused: focusedPart() });
};

const focusedPart = () => document.activeElement?.closest("[data-part]")?.getAttribute("data-part") ?? null;

class ChangeAccount extends Command.Service<ChangeAccount>()("ownmcp/ChangeAccount", {
  args: { account: Schema.String, label: Schema.String, change: Change },
  success: AccountMessage,
}) {
  static readonly layer = this.toLayer(({ account, label, change }) =>
    Effect.gen(function* () {
      const done = yield* Effect.result(changeAccount(change, account));
      if (Result.isSuccess(done)) yield* note(account, done.success.state);
      yield* Effect.ignore(readAccounts);
      return AccountMessage.Changed({
        change,
        state: Result.isSuccess(done) ? done.success.state : null,
        failure: Result.isSuccess(done) ? null : failureText(done.failure, changing[change](label)),
        found: foundIn(now(), account),
        focused: focusedPart(),
      });
    }),
  );
}

class ReadAgain extends Command.Service<ReadAgain>()("ownmcp/ReadAgain", {
  args: { selector: Schema.String },
  success: AccountMessage,
}) {
  static readonly layer = this.toLayer(({ selector }) =>
    Effect.map(Effect.result(readAccounts), (read) => {
      const found = Result.isSuccess(read) ? foundIn(now(), selector) : null;
      return found === null ? AccountMessage.Focused() : AccountMessage.Read({ found, known: now(), focused: focusedPart() });
    }),
  );
}

class ReadForAgain extends Command.Service<ReadForAgain>()("ownmcp/ReadForAgain", {
  args: { selector: Schema.String },
  success: AccountMessage,
}) {
  static readonly layer = this.toLayer(({ selector }) =>
    Effect.gen(function* () {
      const read = yield* Effect.result(readAccounts);
      const found = Result.isSuccess(read) ? foundIn(now(), selector) : null;
      const files: FilesRead = found?.account?.state === "deleting" ? yield* readFiles(selector) : { step: "reading" };
      return AccountMessage.ReadForAgain({ found, files, known: now(), focused: focusedPart() });
    }),
  );
}

const Use = Html.ref("Account.use", "div");

const Back = Html.ref("Account.back", "a");

const seenBy = ({ found, pending, deletion }: Pick<Model, "found" | "pending" | "deletion">) => {
  const seen = seenIn(found, deletion);
  return seen.account !== null && pending === "disconnect" ? { ...seen, state: "removing" as const } : seen;
};

const heldBy = (model: Pick<Model, "found" | "pending" | "deletion" | "files">) => (seenBy(model).state === "deleting" ? heldIn(model.deletion, model.files) : null);

const lackIn = ({ found, known, pending, deletion }: Pick<Model, "found" | "known" | "pending" | "deletion">): Lack | null => {
  const { account, state } = seenBy({ found, pending, deletion });
  return known === null || account === null || state === null || !removable(state) ? null : accountLack(known, account);
};

const signsInNow = ({ found, known, pending, deletion }: Pick<Model, "found" | "known" | "pending" | "deletion">) => {
  const { account, state } = seenBy({ found, pending, deletion });
  const signIn = account === null || known === null || state === "removing" || state === "deleting" ? null : signInFor(known, targetOf(account));
  return signIn !== null && isRunning(signIn);
};

const isStopped = (model: Pick<Model, "found" | "known" | "pending" | "deletion">) => {
  const { state } = seenBy(model);
  return signsInNow(model) || (state !== null && needsPerson(state));
};

const hasSwitch = (model: Pick<Model, "found" | "known" | "pending" | "deletion" | "stores">) => {
  const { state } = seenBy(model);
  return state !== null && removable(state) && !isStopped(model) && lackIn(model) === null && accountsOpen(model.stores);
};

const standing = (refusal: Model["refusal"], { account }: Found) => (refusal !== null && account !== null && unmet(refusal.change, account.state) ? refusal : null);

const targetOf = ({ selector, integration }: NonNullable<Found["account"]>): Target => ({ integration, account: selector });

const asksForFiles = (model: Pick<Model, "found" | "pending" | "deletion" | "files">) => engineDeletes(seenBy(model)) && isUndecided(model.files);

const offersOf = (model: Pick<Model, "found" | "pending" | "deletion" | "files" | "stores">) => entriesFor(asksForFiles(model) ? "disconnected" : seenBy(model).state).filter((entry) => entry === "remove" || areOpen(model.stores, "accounts"));

const named = (model: Pick<Model, "found" | "known" | "pending" | "deletion" | "files" | "stores">) => {
  const { account, state } = seenBy(model);
  const target = account === null || state !== "active" || lackIn(model) !== null || !accountsOpen(model.stores) ? null : targetOf(account);
  const renews = target !== null && model.known !== null && signInFor(model.known, target) === null ? target : null;
  return AccountEvents.Named({ label: account === null ? null : (model.found?.site?.label ?? account.label), offers: withActivity(offersOf(model)), renews });
};

const signInRow = (h: Html.H<typeof AccountMessage.Type>, known: Known, account: NonNullable<Found["account"]>, state: ShownState, { waits, lack }: { readonly waits: boolean; readonly lack: Lack | null }) => {
  if (state === "removing" || state === "deleting") return null;
  const target = targetOf(account);
  const signIn = signInFor(known, target);
  const next = nextSteps[state];
  if (signIn === null && (next === null || next === "resume" || lack !== null)) return null;
  const named = namedIn(known, target);
  const { site } = named;
  const words = () => {
    if (signIn !== null) return { title: isRunning(signIn) ? connectCopy.runningTitle(site) : endTitle(signIn, named), text: rowText(signIn, named) };
    return needsPerson(state) ? needWords[state](site) : { title: accountCopy.unusable, text: null };
  };
  const step = () => {
    if (signIn === null) return next === null ? null : { word: stepWord(next, site), onPress: AccountMessage.ClickedSignIn({ target }) };
    if (isRunning(signIn)) return { word: connectCopy.continue, onPress: AccountMessage.ClickedContinue({ target }) };
    return canTryAgain(signIn) ? { word: connectCopy.tryAgain, onPress: AccountMessage.ClickedTryAgain({ target }) } : null;
  };
  const { title, text } = words();
  const button = step();
  return row(h).key("sign-in").attr("data-sign-in", account.selector).children(
    texts(h).children(h.p.class("text-sm leading-5 font-medium").children(title), text === null ? null : h.p.class("text-muted-foreground text-xs leading-4 text-pretty").children(text)),
    button === null ? null : Button(h, { variant: next === "connect" ? "outline" : "default", size: "sm", props: { disabled: waits, focusableWhenDisabled: true }, onPress: button.onPress }).children(button.word),
    signIn === null || isRunning(signIn) ? null : Button(h, { variant: "ghost", size: "icon-sm", onPress: AccountMessage.ClickedDismiss({ target }) }).attr("aria-label", connectCopy.dismiss).children(Icon(h, XIcon)),
  );
};

const lackRow = (h: Html.H<typeof AccountMessage.Type>, lack: Lack, site: string, { known, linked, waits }: { readonly known: Known; readonly linked: boolean | null; readonly waits: boolean }) => {
  const { title, text } = lackWords(lack, site, known.version);
  const note = noteOf(known, linked, lack._tag === "SwitchedOff" ? "switchedOff" : "failure");
  return row(h).key("lack").children(
    texts(h).attr("role", "status").children(h.p.class("text-sm leading-5 font-medium").children(title), h.p.class("text-muted-foreground text-xs leading-4 text-pretty").children([text, note].filter((part) => part !== null).join(" "))),
    ...WayButtons(h, waysOf(lack), { trying: waits || known.checking !== null, copied: linked, onCheck: AccountMessage.ClickedCheck(), onCopy: AccountMessage.ClickedCopyLink() }),
  );
};

const gone = <Msg>(h: Html.H<Msg>, dialog: DialogParts) =>
  Empty(h, { class: "max-md:px-0" }).children(
    EmptyHeader(h).children(EmptyMedia(h, { variant: "icon" }).children(Icon(h, AtSignIcon)), EmptyTitle(h).children(accountCopy.gone)),
    dialog.finalFocus(h.a.ref(Back)).class(cn(buttonVariants({ variant: "outline", size: "sm" }))).attr("href", AppRoute.Accounts.href()).children(accountCopy.back),
  );

export const AccountNoDeps = Html.component({
  name: "Account",
  props: Schema.Struct({ selector: Schema.String, waiting: Schema.NullOr(Schema.String), asking: Schema.Boolean, entry: Entry }),
  model: Model,
  message: AccountMessage,
  events: AccountEvents,
}).make({
  init: () => ({ found: null, known: null, unread: null, refusal: null, pending: null, late: false, copied: null, linked: null, deletion: null, bytes: null, recordings: null, files: { step: "reading" as const }, keeps: false, folder: null, shows: false, leaves: false, armed: true, unchecked: false, stores: null, halted: {} }),
  update: ($, message) => {
    const { found: before, unread, refusal, pending } = $.model;
    const refocused = (focused: string | null, change: Partial<Model>) => {
      const next = { ...$.model, ...change };
      const evolved = $.evolve(change).emit(named(next));
      const settled = () => AccountMessage.Focused();
      const seen = seenBy(next);
      if (seen.state === null) return next.found === null || focused === null ? evolved : evolved.run(HtmlCommand.focus(Back, settled));
      const unused = !removable(seen.state);
      const lack = lackIn(next);
      const left = { use: (unused && seenBy($.model).state !== seen.state) || lackIn($.model)?._tag !== lack?._tag || (hasSwitch($.model) && !hasSwitch(next)), limits: unused || lack !== null || !limitsOpen(next.stores), times: unused || lack !== null || !areOpen(next.stores, "settings"), hint: unused || lack !== null || !accountsOpen(next.stores), more: offersOf(next).length === 0, again: stepIn(seen, heldBy(next)) !== stepIn(seenBy($.model), heldBy($.model)), details: seen.state === "deleting" };
      return Object.entries(left).some(([part, gone]) => part === focused && gone) ? evolved.run(HtmlCommand.focus(Use, settled)) : evolved;
    };
    const show = (read: Found, focused: string | null, change: Partial<Model>) => {
      const found = { ...read, site: read.site ?? before?.site ?? null };
      return refocused(focused, { ...change, found, refusal: standing(change.refusal ?? refusal, found) });
    };
    const begin = (account: AccountList["accounts"][number], change: typeof Change.Type) =>
      $.evolve({ pending: change, late: false, refusal: null }).run(ChangeAccount.make({ account: account.selector, label: account.label, change }));
    const deletes = (connected: boolean, choice: FilesChoice) => {
      const { deletion, files, recordings } = $.model;
      const { account, site } = before ?? { account: null, site: null };
      const known = deletion === null || deletion.step === "removing" ? null : deletion;
      const total = known?.total ?? (files.step === "read" && files.files.deletion === null ? files.files.files : null);
      return DeleteData.make({ account: $.props.selector, label: account?.label ?? $.props.selector, site: site?.label ?? null, connected, recordings: recordings !== false, files: choice, held: heldBy($.model), total, hasFiles: files.step === "read" ? holdsFiles(files.files) : (known?.hasFiles ?? false) }).pipe(Command.asNoop);
    };
    const triesAgain = () => {
      const choice = storedChoice($.model.files);
      const cleared = { refusal: null, folder: null, unchecked: false };
      if (asksForFiles($.model)) return $.evolve(cleared).emit(AccountEvents.Asked({ entry: "delete" }));
      if (!engineDeletes(seenBy($.model))) return $.evolve({ unchecked: false }).run(ReadForAgain.make({ selector: $.props.selector }));
      return choice === null ? $.evolve({ ...cleared, files: { step: "reading" } }).run(ReadForAgain.make({ selector: $.props.selector })) : $.evolve(cleared).run(deletes(false, choice));
    };
    return AccountMessage.match(message, {
      Read: ({ found, known, focused }) => show(found, focused, { known, unread: null }),
      Failed: ({ failure, known }) => {
        if (failure === null && before === null && unread === null) return $;
        const next = { unread: failure, known, found: failure !== null && before?.account === null ? null : before };
        return $.evolve(next).emit(named({ ...$.model, ...next }));
      },
      Toggled: ({ on }) => {
        const account = before?.account ?? null;
        return account === null || pending !== null ? $ : begin(account, on ? "resume" : "pause");
      },
      ClickedRemove: () => {
        const account = before?.account ?? null;
        return !$.props.asking || account === null || pending === "disconnect" ? $ : begin(account, "disconnect").emit(named({ ...$.model, pending: "disconnect" }));
      },
      ClickedDelete: ({ entry, files }) => ($.props.asking && $.model.recordings !== null && $.model.files.step !== "reading" && $.model.armed && offersOf($.model).includes(entry) ? $.evolve({ refusal: null }).run(deletes(entry === "removeAndDelete", files)) : $),
      ToggledKeep: ({ keeps }) => $.evolve({ keeps }),
      ClickedFiles: () => $.evolve({ shows: true, leaves: false, folder: null }),
      ClickedLeave: () => $.evolve({ leaves: true, folder: null }),
      ClickedAnyway: () => ($.model.shows && engineDeletes(seenBy($.model)) ? $.evolve({ refusal: null, folder: null, unchecked: false, shows: false }).run(deletes(false, "keep")) : $),
      ClickedOpenFolder: () => ($.model.folder === "opening" ? $ : $.evolve({ folder: "opening" }).run(OpenFolder.make({ account: $.props.selector }).pipe(Command.map((result) => AccountMessage.OpenedFolder({ result }))))),
      OpenedFolder: ({ result }) => ($.model.folder === "opening" ? $.evolve({ folder: result }) : $),
      ReadFiles: ({ files: read, focused }) => {
        if (read === null && $.model.files.step !== "reading") return $;
        if (read?.step === "reading" && asksForFiles($.model)) return $;
        const files = read ?? { step: "unknown" as const };
        const keeps = $.model.keeps && (files.step === "unknown" || namesFiles(files));
        const armed = choiceFor(files, keeps) === "keep" || ($.model.armed && !turnsToDelete($.model, { files, keeps }));
        return refocused(focused, { files, keeps, armed, unchecked: $.model.unchecked && files.step !== "read", shows: $.model.shows && heldBy({ ...$.model, files }) !== null });
      },
      Armed: () => $.evolve({ armed: true }),
      ClickedAgain: triesAgain,
      ReadForAgain: ({ found, files, known, focused }) => {
        const read = files.step === "reading" ? { step: "unknown" as const } : files;
        const next = { ...$.model, found: found ?? before, files: read };
        const choice = storedChoice(files);
        const goesOn = engineDeletes(seenBy(next)) && !asksForFiles(next);
        const change = { files: read, unchecked: goesOn && choice === null };
        const shown = found === null ? $.evolve(change) : show(found, focused, { ...change, known, unread: null });
        if (goesOn) return choice === null ? shown : shown.run(deletes(false, choice));
        const entry = offersOf(next).find((offered) => offered !== "remove");
        return entry === undefined ? shown : shown.emit(AccountEvents.Asked({ entry }));
      },
      ChangedDeletion: ({ deletion, focused }) => {
        const ends = $.model.deletion?.step === "deleting" && deletion?.step !== "deleting";
        const shows = ends ? deletion?.step === "answered" && deletion.held !== null : $.model.shows;
        const changed = refocused(focused, { deletion, shows, ...(ends ? { leaves: false, files: { step: "reading" as const } } : {}) });
        return deletion?.step === "stopped" && !deletion.over ? changed.run(ReadAgain.make({ selector: $.props.selector })) : changed;
      },
      Recorded: ({ recordings }) => $.evolve({ recordings }),
      Sized: ({ bytes }) => $.evolve({ bytes }),
      Dismissed: () => $.evolve({ shows: false, keeps: false, folder: null, unchecked: false }).emit(AccountEvents.Dismissed()),
      Waited: () => $.evolve({ late: true }),
      Changed: ({ change, state, failure, found, focused }) => {
        const account = before?.account ?? null;
        const answered: Found = { account: account === null ? null : { ...account, state: state ?? account.state }, site: null, asked: before?.asked ?? firstTurn };
        return show(found ?? answered, focused, { unread: null, refusal: failure === null ? null : { change, text: failure }, pending: pending === change ? null : pending });
      },
      ClickedSignIn: ({ target }) => $.evolve({}).run(AskSignIn.make({ target, opener: openers.step(target.account, target.integration) }).pipe(Command.asNoop)),
      ClickedContinue: ({ target }) => $.evolve({}).run(ShowSignIn.make({ target, opener: openers.step(target.account, target.integration) }).pipe(Command.asNoop)),
      ClickedTryAgain: ({ target }) => $.evolve({}).run(StartSignIn.make({ target, opener: openers.step(target.account, target.integration) }).pipe(Command.asNoop)),
      ClickedDismiss: ({ target }) => $.evolve({}).run(DismissSignIn.make({ target }).pipe(Command.asNoop), HtmlCommand.focus(Use, () => AccountMessage.Focused())),
      ClickedCopy: () => $.evolve({ copied: null }).run(CopyText.make({ text: $.props.selector }).pipe(Command.map((done) => AccountMessage.Copied({ done })))),
      Copied: ({ done }) => $.evolve({ copied: done }),
      ClickedCheck: () => $.evolve({ linked: null }).run(CheckIntegrations.make({ starts: null }).pipe(Command.asNoop)),
      ClickedCopyLink: () => $.evolve({ linked: null }).run(CopyNewestLink.pipe(Command.map((done) => AccountMessage.CopiedLink({ done })))),
      CopiedLink: ({ done }) => $.evolve({ linked: done }),
      Focused: () => $,
      SawHalts: ({ halted }) => $.evolve({ halted }),
      SawStores: ({ stores, focused }) => refocused(focused, { stores }),
    });
  },
  subscriptions: ({ props: { selector, asking, entry }, model }) => [
    Subscription.make("stores", Stream.map(sharedStores, ({ stores }) => AccountMessage.SawStores({ stores, focused: focusedPart() }))),
    Subscription.make(`deletion ${selector}`, Stream.map(deletionOf(selector), (deletion) => AccountMessage.ChangedDeletion({ deletion, focused: focusedPart() }))),
    Subscription.make(`follow halt ${selector}`, followHalt(selector)),
    Subscription.make("halts", Stream.map(halted, (halted) => AccountMessage.SawHalts({ halted }))),
    ...(asking && entry !== "remove" ? [Subscription.make(`size ${selector}`, Stream.map(Stream.fromEffect(storedBytes(selector)), (bytes) => AccountMessage.Sized({ bytes })))] : []),
    ...((asking && entry !== "remove") || engineDeletes(seenBy(model)) ? [Subscription.make(`recordings ${selector} ${asking}`, Stream.map(Stream.concat(Stream.make(null), Stream.fromEffect(hasRecordings(selector))), (recordings) => AccountMessage.Recorded({ recordings })))] : []),
    ...((asking && entry !== "remove") || engineDeletes(seenBy(model)) ? [Subscription.make(`files ${selector} ${asking}`, Stream.map(filesOf(selector), (files) => AccountMessage.ReadFiles({ files, focused: focusedPart() })))] : []),
    Subscription.make(
      `account ${selector}`,
      Stream.map(knowns, (known) => messageOf(known, selector)),
    ),
    Subscription.make("again", Stream.drain(Stream.fromEffect(readAgain))),
    ...(model.armed ? [] : [Subscription.make("arm", Stream.fromEffect(Effect.as(Effect.sleep(untilArmed), AccountMessage.Armed())))]),
    ...(model.pending === "disconnect" && !model.late ? [Subscription.make("late", Stream.fromEffect(Effect.as(Effect.sleep("10 seconds"), AccountMessage.Waited())))] : []),
  ],
  view: (h, model) => {
    const { found, known, unread, refusal, pending, late, deletion, copied, linked, bytes, recordings, files, keeps, folder, shows, leaves, armed, unchecked, stores } = model;
    const { waiting, asking, entry } = h.props;
    const seen = seenBy(model);
    const { account, state } = seen;
    const site = found?.site ?? null;
    const held = heldBy(model);
    const step = stepIn(seen, held);
    const shut = waiting !== null || !areOpen(stores, "accounts");
    const offers = offersOf(model);
    const use = state === null ? null : inUse(state);
    const signsIn = signsInNow(model);
    const lack = lackIn(model);
    const connecting = account === null || known === null || state === null || (tells(seen) && !signsIn) ? null : signInRow(h, known, account, state, { waits: waiting !== null, lack });
    const connected = account !== null && state !== null && removable(state);
    const hidden = connected ? hiddenOf(stores) : null;
    const page = (dialog: DialogParts) => {
      const usePanel = panel(h).key("use").ref(Use);
      const told = DeletionRow(h, dialog, seen, held, { waits: shut || (state === "deleting" && files.step === "reading"), onAgain: AccountMessage.ClickedAgain(), onFiles: AccountMessage.ClickedFiles() });
      return h.div.class("contents").children(
        found !== null && account === null ? gone(h, dialog) : null,
        account === null || state === null
          ? null
          : h.div.key("head").class("flex items-center gap-3").children(
              h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(site === null ? null : Logo(h, site.logo, { class: "size-5" })),
              texts(h).children(
                h.div.class("flex min-w-0 items-center gap-2").children(h.p.class("truncate text-sm leading-5 font-medium").children(site?.label ?? account.label), lack === null || signsIn ? StateBadge(h, signsIn ? "signingIn" : state, { available: accountsOpen(stores), halt: model.halted[account.selector] }) : LackBadge(h, lack)),
                site === null ? null : h.p.class("text-muted-foreground truncate text-sm leading-5").children(account.label),
              ),
            ),
        account === null
          ? null
          : (offers.length === 0 && step !== "files" ? dialog.finalFocus(usePanel) : usePanel).class("outline-none").attrs({ "data-part": "use", tabindex: "-1" }).children(
              told,
              connecting,
              told !== null || (connecting !== null && state === "disconnected")
                ? null
                : lack !== null && known !== null
                ? lackRow(h, lack, site?.label ?? account.integration, { known, linked, waits: waiting !== null })
                : state === "removing"
                ? row(h).key("removing").children(texts(h).children(h.p.class("text-sm leading-5 font-medium").children(accountCopy.removing), status(h).children(late ? accountCopy.removingLate : accountCopy.removingSoon)))
                : connecting !== null && isStopped(model)
                  ? null
                : use === null || !hasSwitch(model)
                  ? row(h).key("unusable").children(h.p.class("text-sm leading-5 font-medium").children(accountCopy.unusable))
                  : row(h).key("usable").children(
                      texts(h).children(h.label.attr("for", "account-use").class("text-sm leading-5 font-medium").children(accountCopy.use), status(h).children(pending === "pause" ? accountCopy.ending : null)),
                      Switch(h, {
                        props: { checked: use, readOnly: pending !== null || waiting !== null },
                        onToggle: ({ checked }) => AccountMessage.Toggled({ on: checked }),
                        class: "data-readonly:cursor-not-allowed data-readonly:opacity-50",
                      }).attr("id", "account-use"),
                    ),
            ),
        hidden === null ? null : panel(h).key("hidden").children(row(h).children(texts(h).children(h.p.class("text-sm leading-5 font-medium").children(hidden.title), h.p.class("text-muted-foreground text-xs leading-4 text-pretty").children(hidden.text)))),
        !connected || site === null || lack !== null || !limitsOpen(stores) ? null : Limits(h, { key: `limits ${account.selector}`, props: { account: account.selector, state: account.state } }),
        !connected || site === null || lack !== null || !areOpen(stores, "settings") ? null : Times(h, { key: `times ${account.selector}`, props: { account: account.selector, state: account.state, waits: waiting !== null } }),
        account === null ? null : DataParts(h, seen),
        account === null || state === "deleting"
          ? null
          : h.section.key("details").attrs({ "aria-labelledby": "account-details", "data-part": "details" }).class("flex flex-col gap-2").children(
              h.h2.attr("id", "account-details").class("text-muted-foreground text-xs leading-4 font-medium").children(accountCopy.details),
              panel(h).children(
                row(h).children(h.p.class("min-w-0 grow text-sm leading-5 font-medium").children(accountCopy.runsOn), h.p.class("text-muted-foreground shrink-0 text-sm leading-5").children(accountCopy.device)),
                row(h).children(
                  texts(h).children(
                    h.p.class("text-sm leading-5 font-medium").children(accountCopy.identifier),
                    status(h).children(copied === null ? null : copied ? accountCopy.copied : accountCopy.uncopied),
                  ),
                  h.p.class("selectable text-muted-foreground shrink-0 text-sm leading-5").attr("data-slot", "account-selector").children(account.selector),
                  CopyButton(h, { label: accountCopy.copy, copied, onCopy: AccountMessage.ClickedCopy() }),
                ),
              ),
            ),
        waitingOrFailure(h, { loaded: found !== null, waiting, failure: (explainsList(stores) ? null : unread) ?? refusal?.text ?? (unchecked && !(shows && held !== null) ? uncheckedText : stoppedLine(seen)) }),
        use === null || site === null || lack !== null || !accountsOpen(stores) ? null : Hint(h, { key: "hint", props: { sentence: accountCopy.hint(site.label) } }),
        account === null || state === null
          ? null
          : held !== null
            ? HeldContent(h, dialog, held, { label: account.label, site, deletion, unchecked, leaves, note: folder, waits: shut || files.step === "reading", onOpen: AccountMessage.ClickedOpenFolder(), onLeave: AccountMessage.ClickedLeave(), onAgain: AccountMessage.ClickedAgain(), onAnyway: AccountMessage.ClickedAnyway() })
          : entry === "remove"
            ? RemovalContent(h, dialog, { label: account.label, site, waits: waiting !== null, onRemove: AccountMessage.ClickedRemove() })
            : DeletionContent(h, dialog, { label: account.label, site, connected: entry === "removeAndDelete", bytes, recordings: recordings === true, files, keeps, note: folder, waits: waiting !== null || recordings === null, armed, onKeep: (next) => AccountMessage.ToggledKeep({ keeps: next }), onOpen: AccountMessage.ClickedOpenFolder(), onDelete: (choice) => AccountMessage.ClickedDelete({ entry, files: choice }) }),
      );
    };
    return h.div.class("contents").children(
      found !== null && account === null ? null : StoresNotice(h, { key: "stores", props: { waits: waiting !== null, accounts: connected ? [account.selector] : [], sites: site === null ? [] : [site.label], onAccount: connected } }),
      Dialog(h, { key: "remove", open: asking || (shows && held !== null), onClose: AccountMessage.Dismissed(), view: page }),
    );
  },
});

export const Account = AccountNoDeps.pipe(Component.provide([ChangeAccount.layer, CopyText.layer, DeleteData.layer, OpenFolder.layer, ReadAgain.layer, ReadForAgain.layer]));
