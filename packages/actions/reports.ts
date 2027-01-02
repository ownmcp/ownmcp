import type { CaptureDelete, CaptureDeletion, CaptureOwner } from "@ownmcp.dev/contracts/capture";
import type { ClassResult, DataDeletion, HeldCause } from "@ownmcp.dev/contracts/account-data";
import type { StoreName } from "@ownmcp.dev/contracts/errors";
import type { IntegrationList } from "@ownmcp.dev/contracts/grant";
import type { MissingStore, StorageRenewal, StoreContent, UsedLimit } from "@ownmcp.dev/contracts/storage";
import { DateTime } from "effect";
import { type AlsoThere, type Connected, type ConnectRequest, type Disconnected, editorRefusal, type LeftReason, localClients, type OtherEntry, type Step, type UndoRequest } from "./clients.ts";

const plain = /^[\w@%+=:,./\\-]+$/u;

const quoted = (word: string) => (plain.test(word) ? word : `"${word.startsWith("/") ? word.replace(/[$`"\\]/gu, "\\$&") : word}"`);

const indented = (text: string) =>
  text
    .trimEnd()
    .split("\n")
    .map((line) => (line === "" ? "" : `  ${line}`))
    .join("\n");

const paragraphs = (...parts: ReadonlyArray<string>) => parts.join("\n\n");

const nameOf = (client: string) => localClients.find(({ id }) => id === client)?.name ?? client;

const standing = (client: string, sentence: string) => (client === "grok-build" ? `${sentence} ${editorRefusal}.` : sentence);

export const commandLine = (command: ReadonlyArray<string>) => command.map(quoted).join(" ");

const run = (command: ReadonlyArray<string>) => paragraphs("Run this command:", indented(commandLine(command)));

const placement = ({ place, key }: Step, destination: string) => {
  if (place === "whole_file") return `Create ${destination} with this content. If there is an empty file already, use that one:`;
  if (place === "start_of_file") return `Open ${destination}, add this entry right after the first {, and keep everything else in the file:`;
  if (place === "start_of_servers") return `Open ${destination}, find ${key.split(".")[0]}, add this entry right after the { that follows it, and keep everything else in the file:`;
  return `Add this entry to ${destination} and keep any existing entries. If the file does not exist yet, create it with this content:`;
};

const addition = (step: Step, destination: string) => (step.command === undefined ? paragraphs(placement(step, destination), indented(step.entry ?? "")) : run(step.command));

const replacement = ({ commandBefore, command, key, entry = "" }: Step, destination: string) =>
  commandBefore === undefined || command === undefined
    ? paragraphs(key.endsWith(".args") ? `Set the value of ${key} in ${destination} to this:` : `Replace ${key} in ${destination} with this:`, indented(entry))
    : paragraphs("Run these two commands, one after the other:", indented([commandBefore, command].map(commandLine).join("\n")));

const removal = ({ command, key }: Step, destination: string) => (command === undefined ? `Remove ${key} from ${destination}.` : run(command));

export const observations = {
  absent: "The file has no entry for OwnMCP.",
  own_fingerprint: "The file has the entry for OwnMCP.",
  foreign_entry: "The file has another entry with the name ownmcp.",
} as const;

export const affected = ({ changed = [], destination }: { readonly changed?: ReadonlyArray<string>; readonly destination: string }) =>
  changed.length === 0 ? [] : [`Something else in ${destination} changed or disappeared at the same moment: ${allOf(changed)}. Check it in the file. OwnMCP keeps no copy.`];

export const accessBack = (others: ReadonlyArray<string> = []) => others.map((other) => `${nameOf(other)} uses the same profile, so it has its access back too.`);

const mayNameAnother = ({ entry }: OtherEntry) => entry === "changed" || entry === "unsure";

export const accessEnded = ({ alsoDisconnected = [], otherEntries = [] }: Pick<Disconnected, "alsoDisconnected" | "otherEntries">) =>
  alsoDisconnected.map((other) => (otherEntries.some((entry) => entry.client === other && mayNameAnother(entry)) ? `${nameOf(other)} used the same profile, and the access of that profile ended.` : `${nameOf(other)} used the same profile, so it is disconnected too.`));

export const entriesGone = (names: ReadonlyArray<string>) => `The settings of ${allOf(names)} have no entry for OwnMCP any more.`;

export const namesWithoutEntry = (entries: ReadonlyArray<OtherEntry> = []) => entries.flatMap(({ client, entry }) => (entry === "gone" ? [nameOf(client)] : []));

const uninstalling = (name: string) => `To remove it, open Settings in ${name}, then "Desktop app", select "Manage" next to "Extensions" and uninstall OwnMCP.`;

const entryStays = {
  gone: () => [],
  left: (name: string, _: string, destination?: string) => [`The settings of ${name} still have an entry for OwnMCP${destination === undefined ? "" : ` in ${destination}`}. Remove it there.`],
  extension: (name: string, _: string, destination?: string) => [`${name} still has the extension OwnMCP${destination === undefined ? "" : ` in ${destination}`}. ${uninstalling(name)}`],
  changed: (name: string, places: string) => [`OwnMCP left an entry in the ${places} of ${name} as it is, because it was changed or names another profile. Check the ${places} of ${name}. ${name} may still have access.`],
  unsure: (name: string, places: string) => [`OwnMCP may still be in the ${places} of ${name}. Check them. If they name another profile, ${name} may still have access.`],
} satisfies { readonly [entry in OtherEntry["entry"]]: (name: string, places: string, destination?: string) => ReadonlyArray<string> };

const placesOf = (client: string) => (Object.values(localClients.find(({ id }) => id === client)?.systems ?? {}).some(({ extensions }) => extensions !== undefined) ? "settings and extensions" : "settings");

const textsOf = ({ client, entry, destination, changed = [] }: OtherEntry) => [...entryStays[entry](nameOf(client), placesOf(client), destination), ...(destination === undefined ? [] : affected({ destination, changed }))];

export const entriesLeft = (entries: ReadonlyArray<OtherEntry> = []) => [...new Set(entries.map(({ client }) => client))].flatMap((client) => [...new Set(entries.filter((entry) => entry.client === client).flatMap(textsOf))]);

export const strayEnded = (client: string, profile: string | undefined) => (profile === undefined ? [] : [`The settings of ${nameOf(client)} named the ${profile} profile, so OwnMCP ended the access of that profile too.`]);

const unfinished = ({ destination, observed }: Extract<Connected, { readonly state: "unresolved" }>) => observed === "unreadable" ? `OwnMCP cannot read ${destination} any more. Repair it in an editor, then run the same command again.` : paragraphs(`The last change of ${destination} did not finish. ${observations[observed]}`, "Run the same command again.");

const connected = (result: Connected, { client }: typeof ConnectRequest.Type) => {
  const name = nameOf(client);
  switch (result.state) {
    case "applied":
      return `${name} is connected through ${result.destination}.\n${result.next}`;
    case "already_registered":
      return `${name} is already connected through ${result.destination}.\n${result.next}`;
    case "already_configured":
      return standing(client, `${name} is already connected through ${result.destination}.`);
    case "not_supported":
      return `${name} version ${result.build} cannot use OwnMCP yet, and no settings were changed. If a later version of ${name} adds support, run this command again after updating.`;
    case "client_managed": {
      const { step, destination, reason } = result;
      if (reason === "extension") return paragraphs(`${name} is not connected yet.`, `Open this file with ${name}:`, indented(destination), `${name} asks if you want to install OwnMCP. It warns you about access to your computer and can ask twice. Select "Install" each time.`, `If ${name} does not ask, open Settings in ${name}, then "Desktop app", and select "Manage" next to "Extensions". Select "Advanced settings", then "Install extension", and choose the file.`, step.after);
      if (reason === "replacement") return paragraphs(standing(client, `${name} still has an older entry for OwnMCP.`), replacement(step, destination), step.after);
      return paragraphs(standing(client, `${name} is not connected yet.`), addition(step, destination), step.after);
    }
    case "unresolved":
      return unfinished(result);
  }
};

const connection = (result: Connected, request: typeof ConnectRequest.Type) => paragraphs(connected(result, request), ...(result.state === "not_supported" ? [] : affected(result)));

export const connectReport = (result: Connected, request: typeof ConnectRequest.Type) => {
  const text = connection(result, request);
  if (result.state === "unresolved" || result.state === "not_supported") return text;
  const { alsoConnected, profile, withoutAccess } = result;
  const again = accessBack(alsoConnected);
  if (withoutAccess !== undefined) return paragraphs(text, ...again, `The ${withoutAccess} profile has no access to any accounts. Open OwnMCP, go to Assistants, and choose which accounts it can use.`);
  return paragraphs(text, ...again, ...(profile === undefined ? [] : [`${nameOf(request.client)} uses the ${profile} profile in OwnMCP.`]));
};

const entryLeft: { readonly [reason in LeftReason]: string } = {
  changed: "The entry for OwnMCP was changed, so OwnMCP left it as it is.",
  unreadable: "OwnMCP cannot read them, so the entry for OwnMCP may still be there.",
  failed: "OwnMCP could not remove the entry from its settings. Run the same command again to remove it.",
};

const alsoThere = (name: string, places: ReadonlyArray<AlsoThere> = []) =>
  places.flatMap(({ destination, reason, step }) => (reason === "extension" ? [`${name} also has the extension OwnMCP in ${destination}. ${uninstalling(name)}`] : [`There is an entry for OwnMCP in ${destination} too.`, removal(step, destination)]));

const undoing = (result: Disconnected, name: string) => {
  const toCheck = (left: string, points = "names") => `OwnMCP ended every connection it set up for ${name}. Check the settings of ${name}. ${left} If it ${points} another profile, ${name} may still have access.`;
  const ended = "alsoLeft" in result && result.alsoLeft !== undefined ? toCheck(entryLeft[result.alsoLeft]) : `${name} is disconnected from OwnMCP.`;
  switch (result.state) {
    case "removed":
      return `${ended} The entry for OwnMCP is gone from ${result.destination}.`;
    case "already_absent":
      return `${ended} ${result.destination} has no entry for OwnMCP.`;
    case "client_managed":
      if (result.reason === "extension") return paragraphs(`${ended} It still has the extension OwnMCP in ${result.destination}.`, uninstalling(name), ...alsoThere(name, result.alsoThere));
      return paragraphs(`${ended} Its settings still have the entry for OwnMCP.`, removal(result.step, result.destination), ...alsoThere(name, result.alsoThere), result.step.after);
    case "unresolved":
      if (result.observed === "foreign_entry") return paragraphs(toCheck(`The settings of ${name} have another entry with the name ownmcp. OwnMCP left it as it is.`, "starts OwnMCP with"), unfinished(result), ...alsoThere(name, result.alsoThere));
      return paragraphs(result.observed === "unreadable" ? toCheck(entryLeft.unreadable) : ended, unfinished(result), ...alsoThere(name, result.alsoThere));
    case "entry_left":
      return result.reason === "failed" ? `${ended} ${entryLeft.failed}` : toCheck(entryLeft[result.reason]);
  }
};

export const undoReport = (result: Disconnected, { client }: typeof UndoRequest.Type) => {
  const { closedProfile, maybeByHand, otherEntries } = result;
  const without = namesWithoutEntry(otherEntries);
  return paragraphs(
    undoing(result, nameOf(client)),
    ...(result.state === "entry_left" ? [] : affected(result)),
    ...accessEnded(result),
    ...(without.length === 0 ? [] : [entriesGone(without)]),
    ...entriesLeft(otherEntries),
    ...strayEnded(client, closedProfile),
    ...(maybeByHand === undefined ? [] : [`A program that gives the same name used the ${maybeByHand} profile in the last 30 days. It may be a second setup that was made by hand, for example in a project folder, and it may still have access. To end that access, open OwnMCP, go to Assistants, and set its accounts and "New accounts" to "No access".`]),
  );
};

const dataNames: { readonly [name: string]: string } = { browser: "the browser folder with its sign-in", mirror: "the stored messages", capture: "the recordings" };

const dataName = (name: string) => dataNames[name] ?? name;

const heldBecause: { readonly [cause in HeldCause]: string } = {
  locked: "The keyring of this device is locked.",
  inUse: "Another program still uses it.",
  fileError: "The system did not let go of a file.",
  unknownClass: "This version of OwnMCP does not know it.",
  rotationOpen: "A change of its key has not finished.",
};

const heldName = ({ name, cause }: Extract<ClassResult, { readonly result: "held" }>) => (name === "mirror" && cause === "locked" ? "the key of the stored messages" : dataName(name));

const otherFiles = { none: [], some: ["other files"], unknown: ["maybe other files"] };

const filesIn = (folder: string, files: number, others: keyof typeof otherFiles) => {
  const named = [...(files === 0 ? [] : [`${files} saved ${files === 1 ? "file" : "files"}`]), ...otherFiles[others]];
  return named.length === 0 ? `the folder ${folder}` : `${named.join(" and ")} in ${folder}`;
};

const filesOf = (entry: ClassResult) => {
  if (entry.result === "erased") return [...(entry.emptied === undefined ? [] : [`Deleted: the files in ${entry.emptied}.`]), ...(entry.folder === undefined ? [] : [`Still on this device: the files in ${entry.folder}.`])];
  if (entry.result === "held" || entry.folder === undefined) return [];
  return [`Still on this device: ${filesIn(entry.folder, entry.files ?? 0, entry.others ?? "none")}. The OwnMCP app ends the deletion: delete the account there, and choose whether its files go or stay.`];
};

const allOf = (names: ReadonlyArray<string>) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")}${names.length > 2 ? "," : ""} and ${names.at(-1)}`);

const nextTry = "OwnMCP tries again every 30 seconds and at its next start.";

export const deletionReport = ({ state, classes }: DataDeletion) => {
  const files = classes.flatMap(filesOf);
  if (state === "erased") return paragraphs("The account and its data are deleted from this device. A new sign-in adds a new account.", ...files);
  const listed = (label: string, result: "erased" | "retained") => {
    const names = classes.flatMap((entry) => (entry.result === result && filesOf(entry).length === 0 ? [dataName(entry.name)] : []));
    return names.length === 0 ? [] : [`${label}: ${allOf(names)}.`];
  };
  const held = classes.flatMap((entry) => (entry.result === "held" ? [`Not deleted yet: ${heldName(entry)}. ${heldBecause[entry.cause]}`] : []));
  const next = state === "deleting" ? [`The account is being deleted. ${nextTry} A new sign-in adds a new account.`] : held.length === 0 ? [] : [`${nextTry} Until then the account cannot be connected.`];
  return paragraphs(...listed("Deleted", "erased"), ...held, ...next, ...listed("Still on this device", "retained"), ...files);
};

const ownerText = (owner: CaptureOwner) => `  ${"account" in owner ? owner.account : owner.site}: ${Math.ceil(owner.bytes / 1024)} KB${owner.opens ? "" : ", and OwnMCP cannot open its file"}`;

const captureCommands = [["--account", "ACCOUNT"], ["--site", "SITE"]].map((owner) => `  ${commandLine(["ownmcp", "capture", "delete", ...owner])}`).join("\n");

export const captureReport = ({ deletion, owners }: CaptureDeletion, { account, site, recording }: CaptureDelete) => {
  if (deletion === null) return owners.length === 0 ? "This device has no recordings." : paragraphs("Recordings on this device:", owners.map(ownerText).join("\n"), "To delete the recordings of one of them, run one of these commands with its name:", captureCommands);
  if (recording !== undefined) return deletion.result === "erased" ? `The recording ${recording} is deleted.` : paragraphs(`Not deleted yet: the recording ${recording}. ${heldBecause[deletion.cause]}`, nextTry);
  const name = account ?? site ?? "";
  if (deletion.result === "erased") return paragraphs(`This device has no recordings of ${name}.`, ...(owners.length === 0 ? [] : ["It still has recordings of:", owners.map(ownerText).join("\n")]));
  return paragraphs(`Not deleted yet: the recordings of ${name}. ${heldBecause[deletion.cause]}`, nextTry);
};

const signInNote: { readonly [A in IntegrationList["integrations"][number]["auth"]]: string } = { browserSession: "", anonymous: ", needs no sign-in", steps: ", sign-in in steps" };

export const integrationReport = ({ integrations }: IntegrationList) =>
  integrations.length === 0 ? "This version of OwnMCP has no sites." : paragraphs("This version of OwnMCP has these sites:", integrations.map(({ integration, label, auth, newerVersion }) => `  ${label} (${integration})${signInNote[auth]}${newerVersion === undefined ? "" : `, version ${newerVersion} waits`}`).join("\n"), ...(integrations.some(({ newerVersion }) => newerVersion !== undefined) ? ["To install what waits, run ownmcp integration refresh."] : []));

const listedAs = <Text>(texts: { readonly [name: string]: Text }, name: string) => (Object.hasOwn(texts, name) ? texts[name] : undefined);

const storeFile: { readonly [S in StoreName]: string } = { journal: "storage/dispatch.sqlite", settings: "storage/settings.sqlite", accounts: "fence/fence.db", account_list: "accounts.sqlite", registrations: "storage/registrations.sqlite" };

const contents: { readonly [C in StoreContent]: string } = {
  sent_record: "The record of what was sent. A message that was already sent can be sent a second time once the limits are free again.",
  used_limits: "The count of used limits. Every limit then counts as used up until it resets, and nothing is sent in the first hour.",
  site_waits: "How long a site asked OwnMCP to wait.",
  repeat_guard: "The guard against sending the same content again within 10 minutes.",
  stored_answers: "All stored answers. OwnMCP reads them from the site again.",
  own_limits: "The limits you set. The limits of each integration apply again.",
  working_times: "The active times and closed days. Without them, assistants can act at any time.",
  earlier_settings: "The earlier values of these settings, so none can be restored.",
  sign_ins: "Which sign-in and which stored data belong to each account.",
  account_states: "Which accounts are on this device, and whether each one is paused or disconnected.",
  assistant_sign_ins: "The sign-in of each assistant on the private network. Each of them has to sign in again.",
  assistant_rights: "What each of these assistants may do. After its new sign-in, it can read and write with every account until you change that.",
};

const minute = 60_000;

const timeText = (until: DateTime.Utc) => `${new Date(Math.ceil(DateTime.toEpochMillis(until) / minute) * minute).toISOString().slice(0, 16).replace("T", " ")} UTC`;

const usedText = (limits: ReadonlyArray<UsedLimit>) =>
  [...new Set(limits.map(({ account, integration }) => `${integration} (${account})`))].map((holder) => {
    const held = limits.filter(({ account, integration }) => holder === `${integration} (${account})`);
    return `${holder}: ${held.map(({ name, until }) => `${name ?? "all actions together"} until ${timeText(until)}`).join(", ")}`;
  });

const wayOn = ({ store, state, restartFirst, canRenew }: MissingStore) => {
  if (store === "accounts" || store === "account_list") return "This version of OwnMCP cannot start a new one.";
  if (!Object.hasOwn(storeFile, store)) return "This version of OwnMCP cannot start a new one. Update OwnMCP, then open it again.";
  const command = run(["ownmcp", "storage", "renew", "--store", store]);
  if (!restartFirst && !canRenew) return "OwnMCP cannot start a new one now.";
  if (state !== "missing") return paragraphs("To start a new one without these:", command, "OwnMCP then keeps the old file beside the new one, with the time and .lost at the end of its name, until you delete the data of all accounts.");
  return restartFirst ? paragraphs("OwnMCP had this file open when it went missing. To start a new one without these, quit OwnMCP and open it again first.", command) : paragraphs("To start a new one without these:", command);
};

const reopened = "quit OwnMCP and open it again";

const changesLost = `If you moved it or have a backup, put it back, then ${reopened}. A backup lacks every change made after it.`;

const wayBack: { readonly [S in StoreName]: string } = {
  journal: `If you moved it, put it back, then ${reopened}. Everything below is then kept. Do not use an older backup: it does not know what OwnMCP sent after it, so a message could be sent a second time.`,
  settings: changesLost,
  accounts: changesLost,
  account_list: changesLost,
  registrations: `If you moved it, put it back, then ${reopened}. Everything below is then kept. Do not use an older backup: an assistant that you removed after it would have its access back.`,
};

const lossText: { readonly [state in MissingStore["state"]]: (lost: MissingStore) => string } = {
  missing: ({ file, store }) => `The file ${file} is missing. ${listedAs(wayBack, store) ?? changesLost}`,
  key_missing: ({ file }) => `The key for the file ${file} is no longer on this device, so OwnMCP cannot open the file.`,
  key_malformed: ({ file }) => `The key that this device keeps for the file ${file} is not a key of OwnMCP, so OwnMCP cannot open the file or start a new one.`,
  unreadable: ({ file }) => `The file ${file} is damaged, or its key does not fit, so OwnMCP cannot open it.`,
};

const missingText = (missing: MissingStore, usedLimits: ReadonlyArray<UsedLimit>) =>
  paragraphs(
    lossText[missing.state](missing),
    indented(missing.lost.map((content) => `${listedAs(contents, content) ?? `Data that this version of OwnMCP has no words for: ${content}.`}${content === "used_limits" ? usedText(usedLimits).map((line) => `\n  ${line}`).join("") : ""}`).join("\n")),
    wayOn(missing),
  );

export const renewalReport = ({ renewed, missing, usedLimits }: StorageRenewal) => {
  const rest = missing.map((held) => missingText(held, usedLimits));
  if (renewed === null) return rest.length === 0 ? `No file of OwnMCP is missing or unreadable. Nothing was changed. If you just put a file back, ${reopened}.` : paragraphs(...rest, "Nothing was changed.");
  const used = renewed === "journal" && usedLimits.length > 0 ? [paragraphs("These limits count as used up:", indented(usedText(usedLimits).join("\n")))] : [];
  return paragraphs(`OwnMCP started a new file ${listedAs(storeFile, renewed) ?? `for ${renewed}`}.`, ...used, ...rest);
};
