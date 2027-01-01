import type { ClassResult, FilesChoice, FilesHeld, HeldCause } from "@ownmcp.dev/contracts/account-data";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { AccountList } from "@ownmcp.dev/contracts/grant";
import type { Bytes } from "@ownmcp.dev/contracts/storage";
import { Schema } from "effect";
import type { Html } from "effect/ui/html";
import { keyStore, windows, YourKeyStore } from "$lib/platform.ts";
import type { Turn } from "$lib/turn.ts";
import type { Site } from "./access/contract.ts";
import { accountCopy } from "./account-copy.ts";
import { removable, type ShownState } from "./account-state.ts";
import { failureText } from "./catalog.ts";
import { choiceFor, FilesBox, heldReason, IgnoreSecondPress, namesFiles } from "./deletion-files.ts";
import type { Deletion, FilesRead, FolderNote } from "./deletion-run.ts";
import { CircleMinusIcon, HistoryIcon } from "./icons.ts";
import { Logo } from "./logo.ts";
import { type RemovalStep, signInItem } from "./removal.ts";
import { sizeText } from "./storage.ts";
import { Button } from "./ui/button.ts";
import { DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, type DialogParts, DialogTitle } from "./ui/dialog.ts";
import { DropdownMenu } from "./ui/dropdown-menu.ts";
import { Icon } from "./ui/icon.ts";
import { MoreHorizontalIcon, Trash2Icon } from "./ui/icons.ts";

const copy = {
  entry: "Delete data on this device",
  title: { connected: "Remove this account and delete its data?", removed: "Delete the data of this account?" },
  endsText: "Assistants and apps can no longer use it.",
  deleted: "Deleted",
  deletedText: ({ size, recordings, files }: { readonly size: string | null; readonly recordings: boolean; readonly files: "saved" | "own" | null }) => {
    const recorded = recordings ? ", recordings" : "";
    if (files === "saved") return `Saved messages, profiles${recorded} and files, and the sign-in. This cannot be undone.`;
    return `Saved messages and profiles${recorded}, ${files === "own" ? "the files in this folder, " : ""}and the sign-in${size === null || files === "own" ? "" : `: ${size} on this device`}. This cannot be undone.`;
  },
  staysText: (site: string | null, files: boolean) => `${files ? "The files, and your" : "Your"} account on ${site ?? "the site"}. OwnMCP also keeps the limits, the active times, a record of changes, and which assistants could use it.`,
  later: "Later",
  laterText: "If you sign in again, it starts as a new account. Used limits still count until they reset.",
  confirm: { connected: "Remove and delete data", removed: "Delete data" },
  removingSoon: "A change that is running has 5 seconds to finish. Then the browser of this account closes and its data is deleted. This goes on when you leave this page, but do not quit OwnMCP before the data is deleted.",
  removingLate: "The browser of this account does not answer. This can take up to a minute, then its data is deleted. This goes on when you leave this page, but do not quit OwnMCP before the data is deleted.",
  running: "Deleting the data of this account",
  runningText: "This can take about 25 seconds. It goes on when you leave this page.",
  again: "Try again",
  files: "Show files",
  data: "Data on this device",
  parts: { mirror: "Saved messages and profiles", browser: "Sign-in and browser", capture: "Recordings", file: "Files", other: "Other data" },
  part: { running: "Deleting", erased: "Deleted", kept: "Kept", held: "Still on this device" },
  retried: "OwnMCP also tries again by itself every 30 seconds.",
  gone: "The data of this account is deleted",
  goneText: "You have nothing left to do. The account leaves the list by itself.",
  unsure: "Some data of this account may still be on this device",
  unsureText: "OwnMCP tries again by itself every 30 seconds and at its next start.",
  unfinished: "Deleting its data did not finish",
  unstarted: "The account is removed, but its data is still on this device. You can try again.",
};

const causes: { readonly [cause in HeldCause]: { readonly title: string; readonly help: string } } = {
  locked: windows ? { title: `OwnMCP could not remove a key from ${keyStore}`, help: "You can try again." } : { title: `${YourKeyStore} is locked`, help: "Unlock it, then try again." },
  inUse: { title: "Another program may have files of this account open", help: "Quit that program, such as a backup or a virus scanner, then try again." },
  fileError: { title: "Your device did not let OwnMCP delete a file", help: "You can try again." },
  unknownClass: { title: "This version of OwnMCP does not know part of this data", help: "Update OwnMCP, then try again." },
  rotationOpen: { title: "OwnMCP did not finish an earlier change to this data", help: "Quit OwnMCP and open it again, then try again." },
};

type Held = AccountList["accounts"][number];

export type Seen = { readonly account: Held | null; readonly state: ShownState | null; readonly deletion: Deletion | null };

export const seenIn = (found: { readonly account: Held | null; readonly asked: Turn } | null, deletion: Deletion | null): Seen => {
  const account = found?.account ?? null;
  if (found === null || account === null) return { account: null, state: null, deletion };
  if (deletion === null) return { account, state: account.state, deletion };
  if (deletion.step === "removing" || deletion.step === "deleting") return { account, state: deletion.step, deletion };
  const newer = found.asked > deletion.at;
  if (deletion.step === "stopped") return { account, state: !newer && deletion.during === "deleting" && deletion.error._tag !== "InputInvalid" && removable(account.state) ? "disconnected" : account.state, deletion };
  if (newer) return { account, state: account.state, deletion: deletion.state === account.state ? deletion : null };
  return deletion.state === "erased" ? { account: null, state: null, deletion } : { account, state: deletion.state, deletion };
};

export const engineDeletes = ({ state, deletion }: Seen) => state === "deleting" && deletion?.step !== "deleting";

export const Entry = Schema.Literals(["remove", "removeAndDelete", "delete"]);

export type Entry = typeof Entry.Type;

export const Offer = Schema.Literals(["activity", ...Entry.literals]);

export type Offer = typeof Offer.Type;

export const entriesFor = (state: ShownState | null): ReadonlyArray<Entry> => (state === null ? [] : removable(state) ? ["remove", "removeAndDelete"] : state === "disconnected" ? ["delete"] : []);

export const hasMenu = (state: ShownState) => entriesFor(state).length > 0;

export const withActivity = (offered: ReadonlyArray<Entry>): ReadonlyArray<Offer> => (offered.length === 0 ? [] : ["activity", ...offered]);

const entries = {
  activity: { value: "activity", label: accountCopy.activity, icon: HistoryIcon },
  remove: { value: "remove", label: accountCopy.remove, icon: CircleMinusIcon },
  removeAndDelete: { value: "removeAndDelete", label: copy.entry, icon: Trash2Icon, destructive: true },
  delete: { value: "delete", label: copy.entry, icon: Trash2Icon, destructive: true },
} as const;

export const AccountMenu = <Msg>(
  h: Html.H<Msg>,
  { key, label, offers, step, onOpenChange, onSignIn, onPick }: { readonly key: string; readonly label: string; readonly offers: ReadonlyArray<Offer>; readonly step: RemovalStep; readonly onOpenChange: (open: boolean) => NoInfer<Msg>; readonly onSignIn: NoInfer<Msg> | null; readonly onPick: (offer: Offer) => NoInfer<Msg> },
) =>
  DropdownMenu(h, {
    key,
    props: { open: step === "menu", items: offers.flatMap((offer) => [entries[offer], ...(offer === "activity" && onSignIn !== null ? [signInItem] : [])]) },
    align: "end",
    class: "w-auto whitespace-nowrap",
    trigger: (element) => Button(h, { variant: "ghost", size: "icon-sm", element }).attr("aria-label", label).children(Icon(h, MoreHorizontalIcon)),
    onOpenChange,
    onPick: (value) => (value === "signIn" ? (onSignIn ?? undefined) : onPick(value)),
  });

export const DeletionContent = <Msg>(
  h: Html.H<Msg>,
  dialog: DialogParts,
  {
    label,
    site,
    connected,
    bytes,
    recordings,
    files,
    keeps,
    note,
    waits,
    armed,
    onKeep,
    onOpen,
    onDelete,
  }: { readonly label: string; readonly site: typeof Site.Type | null; readonly connected: boolean; readonly bytes: Bytes | null; readonly recordings: boolean; readonly files: FilesRead; readonly keeps: boolean; readonly note: FolderNote; readonly waits: boolean; readonly armed: boolean; readonly onKeep: (keeps: boolean) => NoInfer<Msg>; readonly onOpen: NoInfer<Msg>; readonly onDelete: (files: FilesChoice) => NoInfer<Msg> },
) => {
  const form = connected ? "connected" : "removed";
  const choice = choiceFor(files, keeps);
  const box = FilesBox(h, files, { keeps, note, waits, onKeep, onOpen });
  const goes = choice === "keep" || files.step !== "read" ? null : files.files.files > 0 ? "saved" : "own";
  const measured = typeof bytes === "number" && bytes > 0 && box === null ? sizeText(bytes) : null;
  const fact = (name: string, text: string) => [h.dt.class("font-medium").children(name), h.dd.class("text-muted-foreground").children(text)];
  return DialogContent(
    h,
    dialog,
    { closeLabel: accountCopy.close },
    h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(site === null ? null : Logo(h, site.logo, { class: "size-5" })),
    DialogHeader(h).children(DialogTitle(h, dialog).children(copy.title[form]), DialogDescription(h, dialog).children(site === null ? label : accountCopy.removeWhich(label, site.label))),
    DialogBody(
      h,
      { key: "facts", label: copy.title[form] },
      ...(box === null ? [] : [h.div.key("box").class("mb-6").children(box)]),
      h.dl.key("list").class("grid grid-cols-[auto_1fr] gap-x-4 gap-y-2.5 leading-5 text-pretty").children(
        ...(connected ? fact(accountCopy.ends, copy.endsText) : []),
        ...fact(copy.deleted, copy.deletedText({ size: measured, recordings, files: goes })),
        ...fact(accountCopy.stays, copy.staysText(site?.label ?? null, keeps && namesFiles(files))),
        ...fact(copy.later, copy.laterText),
      ),
    ),
    DialogFooter(h).children(
      Button(h, { variant: "outline", size: "sm", element: dialog.close(h.button) }).key("cancel").children(accountCopy.cancel),
      Button(h, { variant: "destructive", size: "sm", props: { disabled: waits || !armed || files.step === "reading", focusableWhenDisabled: true }, onPress: onDelete(choice) }).key(choice).children(copy.confirm[form]),
    ),
  );
};

type Told = { readonly reasons: ReadonlyArray<{ readonly title: string; readonly help: string }>; readonly step: "again" | "files" | null };

const messagesFirst = <Part extends { readonly name: string }>(parts: ReadonlyArray<Part>) => [...parts].sort((left, right) => Number(right.name === "mirror") - Number(left.name === "mirror"));

const besidesFiles = (classes: ReadonlyArray<ClassResult>) => classes.filter(({ name }) => name !== "file");

const heldCauses = (classes: ReadonlyArray<ClassResult>) => [...new Set(messagesFirst(classes).flatMap((part) => (part.result === "held" ? [part.cause] : [])))];

const stoppedText = (error: CatalogError, there: string) =>
  failureText(error, { failed: error._tag === "OutcomeUnknown" ? "" : there, again: "Then try again.", look: "Some of its data may already be deleted. This page shows its real state within a minute." });

const toldIn = ({ state, deletion }: Seen, files: FilesHeld | null): Told | null => {
  if (deletion?.step === "removing") return { reasons: [{ title: accountCopy.removing, help: deletion.late ? copy.removingLate : copy.removingSoon }], step: null };
  if (deletion?.step === "deleting") return { reasons: [{ title: copy.running, help: copy.runningText }], step: null };
  if (state !== "deleting" && state !== "disconnected") return null;
  if (deletion?.step === "stopped")
    return {
      reasons: [
        {
          title: copy.unfinished,
          help: deletion.during === "removing" ? copy.unstarted : stoppedText(deletion.error, state === "deleting" ? "Some of its data is still on this device." : "The account is removed, but its data is still on this device."),
        },
      ],
      step: "again",
    };
  const held = deletion?.step === "answered" ? heldCauses(files === null ? deletion.classes : besidesFiles(deletion.classes)) : [];
  if (state === "deleting" && files !== null) return { reasons: [heldReason(files), ...held.map((cause) => causes[cause])], step: "files" };
  if (held.length > 0) return { reasons: held.map((cause) => causes[cause]), step: "again" };
  if (state === "disconnected") return null;
  return deletion?.step === "answered" ? { reasons: [{ title: copy.gone, help: copy.goneText }], step: null } : { reasons: [{ title: copy.unsure, help: copy.unsureText }], step: "again" };
};

export const tells = (seen: Seen) => toldIn(seen, null) !== null;

export const stepIn = (seen: Seen, files: FilesHeld | null) => toldIn(seen, files)?.step ?? null;

export const badgeOf = (seen: Seen, files: FilesHeld | null): ShownState | null => (seen.state === "deleting" && stepIn(seen, files) !== null ? "notDeleted" : seen.state);

export const DeletionRow = <Msg>(
  h: Html.H<Msg>,
  dialog: DialogParts,
  seen: Seen,
  files: FilesHeld | null,
  { waits, onAgain, onFiles }: { readonly waits: boolean; readonly onAgain: NoInfer<Msg>; readonly onFiles: NoInfer<Msg> },
) => {
  const told = toldIn(seen, files);
  if (told === null) return null;
  const props = { disabled: waits, focusableWhenDisabled: true };
  const button = {
    again: () => Button(h, { size: "sm", props, onPress: onAgain }).key("again").children(copy.again),
    files: () => Button(h, { size: "sm", element: dialog.finalFocus(h.button), onPress: onFiles }).key("files").attr("aria-haspopup", "dialog").children(copy.files),
  };
  return h.div.key("told").class("flex min-h-14 items-center gap-3 px-4 py-2").children(
    h.div.class("flex min-w-0 grow flex-col gap-3").children(
      told.reasons.map(({ title, help }) =>
        h.div.key(title).class("flex flex-col").children(h.p.class("text-sm leading-5 font-medium").children(title), h.p.attr("role", "status").class("text-muted-foreground text-xs leading-4 text-pretty").children(help)),
      ),
    ),
    told.step === null ? null : h.div.attr("data-part", "again").onMount(IgnoreSecondPress()).class("shrink-0").children(button[told.step]()),
  );
};

const partName = (name: string) => (name === "mirror" || name === "browser" || name === "capture" || name === "file" ? copy.parts[name] : copy.parts.other);

type Part = { readonly name: string; readonly result: keyof typeof copy.part };

const filesPart = (classes: ReadonlyArray<ClassResult>, { held, hasFiles }: { readonly held: FilesHeld | null; readonly hasFiles: boolean }): ReadonlyArray<Part> => {
  const part = classes.find(({ name }) => name === "file");
  if (part?.result === "erased" && part.emptied !== undefined) return [{ name: part.name, result: "erased" }];
  if (part?.result === "erased" && part.folder !== undefined) return [{ name: part.name, result: "kept" }];
  return held !== null || (hasFiles && part?.result === "held") ? [{ name: "file", result: "held" }] : [];
};

const partsIn = (deletion: Deletion | null): ReadonlyArray<Part> => {
  if (deletion?.step === "answered") return [...besidesFiles(deletion.classes).map(({ name, result }) => ({ name, result: result === "erased" ? result : ("held" as const) })), ...filesPart(deletion.classes, deletion)];
  if (deletion?.step !== "deleting") return [];
  const isErased = (name: string) => deletion.before.some((part) => part.name === name && part.result === "erased");
  return [
    ...["mirror", "browser", ...(deletion.recordings ? ["capture"] : [])].map((name): Part => ({ name, result: isErased(name) ? "erased" : "running" })),
    ...filesPart(deletion.before, deletion),
  ];
};

export const DataParts = <Msg>(h: Html.H<Msg>, { state, deletion }: Seen) => {
  const known = partsIn(deletion);
  if (known.length === 0) return null;
  const rows = messagesFirst(known);
  return h.section.key("data").attrs({ "aria-labelledby": "account-data", "data-part": "data" }).class("flex flex-col gap-2").children(
    h.h2.attr("id", "account-data").class("text-muted-foreground text-xs leading-4 font-medium").children(copy.data),
    h.div.class("bg-background divide-y overflow-hidden rounded-[10px] border").children(
      rows.map(({ name, result }) =>
        h.div.key(name).class("flex min-h-14 items-center gap-3 px-4 py-2").children(
          h.p.class("min-w-0 grow text-sm leading-5 font-medium").children(partName(name)),
          h.p.class(result === "held" ? "shrink-0 text-sm leading-5 font-medium" : "text-muted-foreground shrink-0 text-sm leading-5").children(copy.part[result]),
        ),
      ),
    ),
    state === "deleting" && deletion?.step === "answered" && heldCauses(deletion.classes).some((cause) => cause !== "unknownClass") ? h.p.class("text-muted-foreground pt-2 text-sm leading-5 text-pretty").children(copy.retried) : null,
  );
};

export const stoppedLine = ({ account, state, deletion }: Seen) => {
  if (account === null || state === null || !removable(state) || deletion?.step !== "stopped") return null;
  const { during, error } = deletion;
  if (during === "deleting") return error._tag === "InputInvalid" ? `Deleting the data of ${account.label} did not finish. The account was connected again in the meantime, so nothing was deleted.` : null;
  return failureText(error, {
    failed: `Removing ${account.label} did not finish, so nothing was deleted.`,
    again: `You can select "${copy.entry}" to try again.`,
    look: "The account may already be removed. This page shows its real state within a minute.",
  });
};
