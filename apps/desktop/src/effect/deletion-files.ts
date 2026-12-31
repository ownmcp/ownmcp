import type { AccountFiles, ClassResult, FilesChoice, FilesHeld } from "@ownmcp.dev/contracts/account-data";
import { Effect } from "effect";
import { Mount } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { Site } from "./access/contract.ts";
import { accountCopy } from "./account-copy.ts";
import type { Deletion, FilesRead, FolderNote } from "./deletion-run.ts";
import { Logo } from "./logo.ts";
import { sizeText } from "./storage.ts";
import { Button } from "./ui/button.ts";
import { Checkbox } from "./ui/checkbox.ts";
import { DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, type DialogParts, DialogTitle } from "./ui/dialog.ts";

const number = new Intl.NumberFormat("en");

const sized = (bytes: number) => (bytes === 0 ? null : sizeText(bytes));

const saved = (count: number) => `${number.format(count)} saved ${count === 1 ? "file" : "files"}`;

const copy = {
  looking: "Looking for saved files",
  folder: "Folder of this account",
  open: "Open folder",
  own: "Files you put in this folder are deleted too.",
  move: "Move out what you want to keep.",
  away: "If your files are on an external drive, connect it before you delete the data.",
  keep: "Keep the files in this folder",
  kept: "All files in this folder stay.",
  keptSaved: "OwnMCP no longer knows them after this.",
  keptOwn: "Only you can delete them after this.",
  still: "The files are still in their folder.",
  unseen: "OwnMCP cannot see if this folder has files.",
  unseenStay: "Files in it stay there.",
  unchecked: "OwnMCP cannot check the files of this account right now. Try again in a moment.",
  notes: { unreachable: "OwnMCP cannot reach this folder.", failed: "This folder did not open." },
  title: {
    folder: (count: number) => (count === 1 ? "The file is not deleted yet" : "The files are not deleted yet"),
    file: (count: number) => (count > 1 ? `${number.format(count)} files are not deleted yet` : "One file is not deleted yet"),
    leave: (count: number) => (count === 1 ? "Delete this account without its file?" : "Delete this account without its files?"),
  },
  noReach: "OwnMCP cannot reach this folder.",
  noReachFar: (count: number) => (count === 1 ? "OwnMCP cannot reach its folder." : "OwnMCP cannot reach their folder."),
  goesOn: "The deletion goes on by itself once the folder is back. If it is on another drive, connect the drive.",
  refused: (count: number) => `Your device did not let OwnMCP delete ${count > 1 ? "them" : "it"}.`,
  quit: (count: number) => `Quit programs that may use ${count > 1 ? "them" : "it"}, then try again.`,
  more: (count: number, size: string | null) => (count > 1 ? [`and ${number.format(count - 1)} more`, ...(size === null ? [] : [size])].join(", ") : size),
  trying: "Trying again now.",
  stay: (count: number) => (count === 0 ? "Files in this folder stay" : `${saved(count)} ${count === 1 ? "stays" : "stay"}`),
  forgets: (count: number) => (count === 1 ? "OwnMCP no longer knows it after this. Only you can delete it then." : "OwnMCP no longer knows them after this. Only you can delete them then."),
  spares: (count: number) => `OwnMCP will not delete ${count === 0 ? "files in this folder" : saved(count)}`,
  sparesHelp: (count: number) => (count === 1 ? "OwnMCP no longer knows it after this. If it still exists, only you can delete it." : "OwnMCP no longer knows them after this. If they still exist, only you can delete them."),
  deleted: "Deleted",
  others: (count: number) => (count === 1 ? "the other file" : `the other ${number.format(count)} files`),
  again: "Try again",
  wait: "Keep waiting",
  without: (count: number) => (count === 1 ? "Delete without the file" : "Delete without the files"),
  anyway: "Delete anyway",
};

export const holdsFiles = ({ files, others }: AccountFiles) => files > 0 || others === "some";

export const namesFiles = (read: FilesRead) => read.step === "read" && read.files.choice !== "keep" && holdsFiles(read.files);

export const choiceFor = (read: FilesRead, keeps: boolean): FilesChoice => (namesFiles(read) && !keeps ? "delete" : "keep");

export const isUndecided = (read: FilesRead) => read.step === "read" && read.files.choice === null && namesFiles(read);

export const storedChoice = (read: FilesRead): FilesChoice | null => (read.step === "read" ? (read.files.choice ?? "keep") : null);

export const turnsToDelete = (before: { readonly files: FilesRead; readonly keeps: boolean }, after: { readonly files: FilesRead; readonly keeps: boolean }) =>
  before.files.step !== "reading" && choiceFor(before.files, before.keeps) === "keep" && choiceFor(after.files, after.keeps) === "delete";

export const uncheckedText = copy.unchecked;

export const FolderButton = <Msg>(h: Html.H<Msg>, note: FolderNote, onPress: NoInfer<Msg>) => Button(h, { variant: "outline", size: "sm", props: { disabled: note === "opening", focusableWhenDisabled: true }, onPress }).children(copy.open);

export const keptText = (note: FolderNote) => (note === "unreachable" || note === "failed" ? { text: null, note: copy.notes[note] } : { text: copy.still, note: null });

export const heldIn = (deletion: Deletion | null, read: FilesRead): FilesHeld | null => {
  const latest = read.step === "read" ? read : null;
  if (deletion === null) return latest?.files.deletion ?? null;
  if (deletion.step === "removing") return null;
  return deletion.step !== "deleting" && latest !== null && latest.asked > deletion.at ? latest.files.deletion : deletion.held;
};

export const heldReason = (held: FilesHeld) => ({ title: copy.title[held.held](held.files), help: held.held === "folder" ? copy.noReachFar(held.files) : copy.refused(held.files) });

const erasedText = (classes: ReadonlyArray<ClassResult>, others: number) => {
  const erased = (name: string) => classes.some((part) => part.name === name && part.result === "erased");
  const parts = [...(others > 0 ? [copy.others(others)] : []), ...(erased("mirror") ? ["saved messages and profiles"] : []), ...(erased("capture") ? ["recordings"] : []), ...(erased("browser") ? ["the sign-in"] : [])];
  const [last, ...before] = parts.toReversed();
  if (last === undefined) return null;
  const text = before.length === 0 ? last : `${before.toReversed().join(", ")}, and ${last}`;
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
};

export const IgnoreSecondPress = Mount.make("ownmcp/IgnoreSecondPress", {}, (part: HTMLElement) =>
  Effect.callback<never>(() => {
    const ignore = (event: MouseEvent) => {
      if (event.detail < 2 || !(event.target instanceof Node && part.contains(event.target))) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener("click", ignore, true);
    return Effect.sync(() => window.removeEventListener("click", ignore, true));
  }),
);

type Opening = { readonly note: FolderNote; readonly waits: boolean };

const Box = <Msg>(
  h: Html.H<Msg>,
  { title, detail, path, button, keep, note, lines }: { readonly title: string; readonly detail: string | null; readonly path?: boolean; readonly button: { readonly key: string; readonly label: string; readonly waits: boolean; readonly onPress: NoInfer<Msg> } | null; readonly keep?: { readonly checked: boolean; readonly onKeep: (keeps: boolean) => NoInfer<Msg> }; readonly note: string | null; readonly lines: ReadonlyArray<string> },
) =>
  h.div.key("files").class("flex flex-col gap-2").children(
    h.div.class("divide-y rounded-[10px] border").children(
      h.div.key("folder").class("flex items-center gap-3 py-2 pr-2 pl-3").children(
        h.div.class("flex min-w-0 grow flex-col").children(
          h.p.class("text-sm leading-5 font-medium wrap-anywhere").children(title),
          detail === null ? null : h.p.class(`text-muted-foreground text-xs leading-4 wrap-anywhere${path === true ? " selectable" : ""}`).children(detail),
        ),
        button === null ? null : Button(h, { variant: "outline", size: "sm", props: { disabled: button.waits, focusableWhenDisabled: true }, onPress: button.onPress }).key(button.key).children(button.label),
      ),
      keep === undefined
        ? null
        : h.div.key("keep").class("flex items-center gap-2 px-3 py-2").children(
            Checkbox(h, { key: "keep", props: { checked: keep.checked, id: "keep-files" }, onToggle: ({ checked }) => keep.onKeep(checked) }),
            h.label.attr("for", "keep-files").class("grow leading-5").children(copy.keep),
          ),
    ),
    h.div.class("leading-5 text-pretty").children(h.p.key("note").attr("role", "status").children(note), h.div.key("lines").attr("role", "status").children(lines.map((line) => h.p.children(line)))),
  );

const openButton = <Msg>({ note, waits }: Opening, onPress: Msg) => ({ button: { key: "open", label: copy.open, waits: waits || note === "opening", onPress }, note: note === "unreachable" || note === "failed" ? copy.notes[note] : null });

export const FilesBox = <Msg>(h: Html.H<Msg>, read: FilesRead, { keeps, onKeep, onOpen, ...opening }: Opening & { readonly keeps: boolean; readonly onKeep: (keeps: boolean) => NoInfer<Msg>; readonly onOpen: NoInfer<Msg> }) => {
  if (read.step === "reading") return h.p.key("looking").attr("role", "status").class("leading-5").children(copy.looking);
  const known = read.step === "read" ? read.files : null;
  if (known !== null && namesFiles(read))
    return Box(h, { title: known.files === 0 ? copy.folder : saved(known.files), detail: known.files === 0 ? null : sized(known.bytes), ...openButton(opening, onOpen), keep: { checked: keeps, onKeep }, lines: keeps ? [copy.kept, known.files === 0 ? copy.keptOwn : copy.keptSaved] : [copy.own, copy.move, copy.away] });
  return known?.others === "none" && known.files === 0 ? null : Box(h, { title: copy.folder, detail: known?.folder ?? null, path: true, ...openButton(opening, onOpen), lines: known?.choice === "keep" ? [copy.kept] : [copy.unseen, copy.unseenStay, copy.away] });
};

export const HeldContent = <Msg>(
  h: Html.H<Msg>,
  dialog: DialogParts,
  held: FilesHeld,
  {
    label,
    site,
    deletion,
    unchecked,
    leaves,
    onOpen,
    onLeave,
    onAgain,
    onAnyway,
    ...opening
  }: Opening & { readonly label: string; readonly site: typeof Site.Type | null; readonly deletion: Deletion | null; readonly unchecked: boolean; readonly leaves: boolean; readonly onOpen: NoInfer<Msg>; readonly onLeave: NoInfer<Msg>; readonly onAgain: NoInfer<Msg>; readonly onAnyway: NoInfer<Msg> },
) => {
  const { files, folder } = held;
  const trying = deletion?.step === "deleting";
  const waits = opening.waits || trying;
  const known = deletion === null || deletion.step === "removing" ? null : deletion;
  const erased = known === null ? null : erasedText(known.step === "answered" ? known.classes : known.before, (known.total ?? files) - files);
  const title = leaves ? copy.title.leave(files) : copy.title[held.held](files);
  const props = { disabled: waits, focusableWhenDisabled: true };
  const again = { key: "again", label: copy.again, waits, onPress: onAgain };
  const checked = (note: string | null) => (unchecked ? copy.unchecked : note);
  const box = () => {
    if (leaves) {
      const [stands, help] = held.held === "folder" ? [copy.spares, copy.sparesHelp] : [copy.stay, copy.forgets];
      return Box(h, { title: stands(files), detail: folder, path: true, button: null, note: null, lines: [help(files)] });
    }
    if (held.held === "folder") return Box(h, { title: files === 0 ? copy.folder : saved(files), detail: folder, path: true, button: again, note: checked(null), lines: [trying ? copy.trying : copy.noReach, copy.goesOn] });
    const opens = openButton(opening, onOpen);
    return Box(h, { title: held.name, detail: copy.more(files, sized(held.bytes)), ...opens, note: checked(opens.note), lines: [trying ? copy.trying : copy.refused(files), copy.quit(files)] });
  };
  const buttons = leaves
    ? [
        Button(h, { size: "sm", element: dialog.close(h.button) }).key("wait").children(copy.wait),
        Button(h, { variant: "destructive", size: "sm", props, onPress: onAnyway }).key("anyway").children(copy.anyway),
      ]
    : [
        Button(h, { variant: "outline", size: "sm", class: "mr-auto", props, onPress: onLeave }).key("without").children(copy.without(files)),
        held.held === "folder" ? Button(h, { size: "sm", element: dialog.close(h.button) }).key("wait").children(copy.wait) : Button(h, { size: "sm", props, onPress: onAgain }).key("again").children(copy.again),
      ];
  return DialogContent(
    h,
    dialog,
    { closeLabel: accountCopy.close },
    h.span.class("bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg").children(site === null ? null : Logo(h, site.logo, { class: "size-5" })),
    DialogHeader(h).children(DialogTitle(h, dialog).children(title), DialogDescription(h, dialog).children(site === null ? label : accountCopy.removeWhich(label, site.label))),
    DialogBody(
      h,
      { key: leaves ? "leave" : held.held, label: title },
      h.div.class("flex flex-col gap-6").onMount(IgnoreSecondPress()).children(
        box(),
        leaves || erased === null ? null : h.dl.class("grid grid-cols-[auto_1fr] gap-x-4 gap-y-3 leading-5 text-pretty").children(h.dt.class("font-medium").children(copy.deleted), h.dd.class("text-muted-foreground").children(erased)),
      ),
    ),
    DialogFooter(h).key(leaves ? "leave" : "held").onMount(IgnoreSecondPress()).children(...buttons),
  );
};
