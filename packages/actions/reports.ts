import type { ClassResult, DataDeletion, HeldCause } from "@ownmcp/contracts/account-data";
import type { IntegrationList } from "@ownmcp/contracts/grant";
import { type Connected, type ConnectRequest, type Disconnected, type LeftReason, localClients, type Step, type UndoRequest } from "./clients.ts";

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

const run = (command: ReadonlyArray<string>) => paragraphs("Run this command:", indented(command.map(quoted).join(" ")));

const addition = ({ command, entry = "" }: Step, destination: string) => (command === undefined ? paragraphs(`Add this entry to ${destination} and keep any existing entries. If the file does not exist yet, create it with this content:`, indented(entry)) : run(command));

const replacement = ({ commandBefore, command, key, entry = "" }: Step, destination: string) =>
  commandBefore === undefined || command === undefined
    ? paragraphs(key.endsWith(".args") ? `Set the value of ${key} in ${destination} to this:` : `Replace ${key} in ${destination} with this:`, indented(entry))
    : paragraphs("Run these two commands, one after the other:", indented([commandBefore, command].map((each) => each.map(quoted).join(" ")).join("\n")));

const removal = ({ command, key }: Step, destination: string) => (command === undefined ? `Remove ${key} from ${destination}.` : run(command));

const observations = {
  absent: "The file has no entry for OwnMCP.",
  own_fingerprint: "The file has the entry for OwnMCP.",
  foreign_entry: "The file has another entry with the name ownmcp.",
} as const;

const affected = ({ changed = [], destination }: { readonly changed?: ReadonlyArray<string>; readonly destination: string }) =>
  changed.length === 0 ? [] : [`Something else in ${destination} changed or disappeared at the same moment: ${allOf(changed)}. Check it in the file. OwnMCP keeps no copy.`];

const unfinished = ({ destination, observed }: Extract<Connected, { readonly state: "unresolved" }>) => observed === "unreadable" ? `OwnMCP cannot read ${destination} any more. Repair it in an editor, then run the same command again.` : paragraphs(`The last change of ${destination} did not finish. ${observations[observed]}`, "Run the same command again.");

const connected = (result: Connected, { client }: typeof ConnectRequest.Type) => {
  const name = nameOf(client);
  switch (result.state) {
    case "applied":
      return `${name} is connected through ${result.destination}.\n${result.next}`;
    case "already_registered":
      return `${name} is already connected through ${result.destination}.\n${result.next}`;
    case "already_configured":
      return `${name} is already connected through ${result.destination}.`;
    case "client_managed": {
      const { step, destination, reason } = result;
      if (reason === "replacement") return paragraphs(`${name} still has an older entry for OwnMCP.`, replacement(step, destination), step.after);
      return paragraphs(`${name} is not connected yet.`, addition(step, destination), step.after);
    }
    case "unresolved":
      return unfinished(result);
  }
};

const connection = (result: Connected, request: typeof ConnectRequest.Type) => paragraphs(connected(result, request), ...affected(result));

export const connectReport = (result: Connected, request: typeof ConnectRequest.Type) => {
  const text = connection(result, request);
  if (result.state === "unresolved") return text;
  const { alsoConnected = [], profile, withoutAccess } = result;
  const again = alsoConnected.map((other) => `${nameOf(other)} uses the same profile, so it has its access back too.`);
  if (withoutAccess !== undefined) return paragraphs(text, ...again, `The ${withoutAccess} profile has no access to any accounts. Open OwnMCP, go to Assistants, and choose which accounts it can use.`);
  return paragraphs(text, ...again, ...(profile === undefined ? [] : [`${nameOf(request.client)} uses the ${profile} profile in OwnMCP.`]));
};

const entryLeft: { readonly [reason in LeftReason]: string } = {
  changed: "The entry for OwnMCP in its settings was changed, so OwnMCP left it as it is.",
  unreadable: "OwnMCP cannot read its settings, so the entry for OwnMCP may still be there.",
  failed: "OwnMCP could not remove the entry from its settings. Run the same command again to remove it.",
};

const undoing = (result: Disconnected, name: string) => {
  const ended = `${name} is disconnected from OwnMCP.`;
  switch (result.state) {
    case "removed":
      return `${ended} The entry for OwnMCP is gone from ${result.destination}.`;
    case "already_absent":
      return `${ended} ${result.destination} has no entry for OwnMCP.`;
    case "client_managed":
      return paragraphs(`${ended} Its settings still have the entry for OwnMCP.`, removal(result.step, result.destination), result.step.after);
    case "unresolved":
      return paragraphs(ended, unfinished(result));
    case "entry_left":
      return `${ended} ${entryLeft[result.reason]}`;
  }
};

export const undoReport = (result: Disconnected, { client }: typeof UndoRequest.Type) => {
  const { alsoDisconnected = [], closedProfile, maybeByHand } = result;
  return paragraphs(
    undoing(result, nameOf(client)),
    ...(result.state === "entry_left" ? [] : affected(result)),
    ...alsoDisconnected.map((other) => `${nameOf(other)} used the same profile, so it is disconnected too.`),
    ...(closedProfile === undefined ? [] : [`The settings of ${nameOf(client)} named the ${closedProfile} profile, so OwnMCP ended the access of that profile too.`]),
    ...(maybeByHand === undefined ? [] : [`A program that gives the same name used the ${maybeByHand} profile in the last 30 days. It may be a second setup that was made by hand, for example in a project folder, and it may still have access. To end that access, open OwnMCP, go to Assistants, and set its accounts and "New accounts" to "No access".`]),
  );
};

const dataNames: { readonly [name: string]: string } = { browser: "the browser folder with its sign-in", mirror: "the stored messages" };

const dataName = (name: string) => dataNames[name] ?? name;

const heldBecause: { readonly [cause in HeldCause]: string } = {
  locked: "The keyring of this device is locked.",
  inUse: "Another program still uses it.",
  fileError: "The system did not let go of a file.",
  unknownClass: "This version of OwnMCP does not know it.",
  rotationOpen: "A change of its key has not finished.",
};

const heldName = ({ name, cause }: Extract<ClassResult, { readonly result: "held" }>) => (name === "mirror" && cause === "locked" ? "the key of the stored messages" : dataName(name));

const allOf = (names: ReadonlyArray<string>) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")}${names.length > 2 ? "," : ""} and ${names.at(-1)}`);

const nextTry = "OwnMCP tries again every 30 seconds and at its next start.";

export const deletionReport = ({ state, classes }: DataDeletion) => {
  if (state === "erased") return "The account and its data are deleted from this device. A new sign-in adds a new account.";
  const listed = (label: string, result: "erased" | "retained") => {
    const names = classes.flatMap((entry) => (entry.result === result ? [dataName(entry.name)] : []));
    return names.length === 0 ? [] : [`${label}: ${allOf(names)}.`];
  };
  const held = classes.flatMap((entry) => (entry.result === "held" ? [`Not deleted yet: ${heldName(entry)}. ${heldBecause[entry.cause]}`] : []));
  const next = state === "deleting" ? [`The account is being deleted. ${nextTry} A new sign-in adds a new account.`] : held.length === 0 ? [] : [`${nextTry} Until then the account cannot be connected.`];
  return paragraphs(...listed("Deleted", "erased"), ...held, ...next, ...listed("Still on this device", "retained"));
};

export const integrationReport = ({ integrations }: IntegrationList) =>
  integrations.length === 0 ? "This version of OwnMCP has no sites." : paragraphs("This version of OwnMCP has these sites:", integrations.map(({ integration, label, auth }) => `  ${label} (${integration})${auth === "anonymous" ? ", needs no sign-in" : ""}`).join("\n"));
