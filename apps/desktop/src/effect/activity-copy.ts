import type { ListedWrite } from "@ownmcp.dev/contracts/attempt";
import { type DeviceAttempt, isListedAttempt, type ListedAttempt } from "@ownmcp.dev/contracts/device-activity";
import type { StoreName } from "@ownmcp.dev/contracts/errors";
import type { Principal } from "@ownmcp.dev/contracts/grant";
import type { ActivityChange, LimitRow } from "@ownmcp.dev/contracts/settings";
import type { Unlisted } from "@ownmcp.dev/contracts/unlisted";
import { actionTitle } from "./access/actions.ts";
import { amountText } from "./limits.ts";

export type LimitWords = Pick<LimitRow, "label" | "window">;

export type Names = {
  readonly site: (integration: string | null) => string | null;
  readonly siteOf: (account: string) => string | null;
  readonly assistant: (profile: string) => string;
  readonly registration: (clientId: string) => string | null;
  readonly program: (client: string) => string;
  readonly limit: (change: { readonly account: string; readonly key: LimitRow["key"]; readonly name: string | null }) => LimitWords | null;
};

export type Told = { readonly sentence: string; readonly named: string | null; readonly word: string | null; readonly result: string | null };

export const activityCopy = {
  you: "You",
  goneAssistant: { heading: "An assistant that is no longer on this device", inSentence: "an assistant that is no longer on this device" },
  unnamedAssistant: { heading: "An assistant", inSentence: "an assistant" },
  goneAccount: "an account that is no longer on this device",
  removedAccount: "An account that is no longer on this device",
  everyAccount: "Show the activity of all accounts",
  accountIs: (site: string | null, label: string) => (site === null ? label : `${site}, ${label}`),
  oneAccount: "One account",
  goneText: "This account is no longer in OwnMCP.",
  goneKept: "This account is no longer in OwnMCP. What was done with it stays in this list.",
  openAccount: "Open account",
  openAccountOf: (label: string) => `Open account: ${label}`,
  running: "Running",
  unclear: "Unclear",
  notDone: "Not done",
  unfinished: "Did not finish",
  done: "Done",
  unlistedChange: "Made another change",
  noValues: "OwnMCP did not keep the values of this change.",
  empty: { title: "Nothing yet", text: "When an assistant changes something, it shows up here." },
  earlier: "Show earlier",
  unreadEarlier: "Earlier entries did not load.",
  unread: { writes: "Actions of assistants did not load.", settings: "Changes of limits and active times did not load.", device: "Changes on this device did not load." },
  since: (day: string) => `OwnMCP started this list anew on ${day}. Earlier entries are not in it.`,
  details: (sentence: string) => `Details: ${sentence}`,
  facts: { account: "Account", action: "Action", result: "Result", ended: "Ended" },
  restore: "Restore",
  restoreOf: (sentence: string) => `Restore: ${sentence}`,
  unrestored: "This setting was not restored.",
  outOfDate: {
    limit: (amount: string) => `changed this limit to ${amount}`,
    times: "changed these active times",
    moment: (day: string, time: string) => (day === "today" ? `at ${time}` : `${day === "yesterday" ? day : `on ${day}`} at ${time}`),
    nothing: ", so nothing was restored.",
    unnamed: "This setting has changed since, so nothing was restored.",
    tooHigh: "The highest value for this limit is lower now, so nothing was restored.",
    disconnected: "This account is disconnected, so nothing was restored.",
  },
} as const;

export const quoted = (words: string) => `“${words}”`;

export const aroundName = (text: string, named: string | null) => {
  const at = named === null ? -1 : text.lastIndexOf(quoted(named));
  return named === null || at < 0 ? null : { before: text.slice(0, at + 1), named, after: text.slice(at + 1 + named.length) };
};

const onSite = (site: string | null) => (site === null ? "" : ` on ${site}`);

const accountOn = (site: string | null) => (site === null ? "an account" : `the ${site} account`);

const verbs: { readonly [S in ListedWrite["state"]]: string } = { pending: "Using", not_sent: "Tried", rejected: "Tried", maybe_committed: "Used", committed: "Used" };

const words: { readonly [S in ListedWrite["state"]]: string | null } = { pending: activityCopy.running, not_sent: activityCopy.notDone, rejected: activityCopy.notDone, maybe_committed: activityCopy.unclear, committed: null };

const resultOf = (state: ListedWrite["state"], site: string) => {
  switch (state) {
    case "pending":
      return activityCopy.running;
    case "committed":
      return activityCopy.done;
    case "maybe_committed":
      return `OwnMCP could not confirm this. It may have gone through or not, so look on ${site} before you ask again.`;
    case "not_sent":
    case "rejected":
      return `This did not go through, so nothing changed on ${site}.`;
  }
};

export const writeTold = ({ tool, integration, state }: Pick<ListedWrite, "tool" | "integration" | "state">, names: Names): Told => {
  const site = names.site(integration);
  return {
    sentence: tool === null ? `Changed something${onSite(site)}` : `${verbs[state]} ${quoted(actionTitle(integration, tool))}${onSite(site)}`,
    named: null,
    word: words[state],
    result: resultOf(state, site ?? "the site"),
  };
};

const limitSentence = (change: Extract<ActivityChange, { readonly setting: "limit" }>, names: Names) => {
  const site = names.siteOf(change.account);
  const held = names.limit(change);
  const what = held?.label ?? change.name ?? "all actions";
  const limit = `the ${site === null ? "" : `${site} `}limit for ${what}`;
  const verb = change.action === "restore" ? "Restored" : "Changed";
  if (change.history !== "retained") return `${verb} ${limit}`;
  const after = amountText(change.values.after, held?.window ?? null);
  return change.action === "restore" ? `${verb} ${limit} to ${after}` : `${verb} ${limit} from ${amountText(change.values.before, null)} to ${after}`;
};

const timesVerbs = { setRule: "Changed the", restore: "Restored the", replace: "Changed all", off: "Turned off the" } as const;

export const changeTold = (change: ActivityChange, names: Names): Told => {
  const site = names.siteOf(change.account);
  return {
    sentence: change.setting === "limit" ? limitSentence(change, names) : `${timesVerbs[change.action]} active times${site === null ? "" : ` of ${site}`}`,
    named: null,
    word: null,
    result: change.history === "retained" ? null : activityCopy.noValues,
  };
};

type Deed = { readonly done: string; readonly plain: string; readonly named: string | null };

type Holder = { readonly words: string; readonly named: string | null };

const deed = (done: string, plain: string, rest: string, named: string | null = null): Deed => ({ done: `${done} ${rest}`, plain: `${plain} ${rest}`, named });

const switched = (on: boolean, label: string, named: string | null = null) => (on ? deed("Turned on", "turn on", label, named) : deed("Turned off", "turn off", label, named));

const renewals: { readonly [S in StoreName]: string } = {
  journal: "a new record of sent messages and used limits",
  settings: "with new limits and active times",
  accounts: "with a new list of accounts",
  account_list: "with a new list of accounts",
  registrations: "a new list of assistants on your private network",
};

const renewalOf = (store: StoreName | Unlisted) => new Map<string, string>(Object.entries(renewals)).get(store) ?? "with a new file";

const byHand = ({ outcome }: { readonly outcome: { readonly kind: string } }) => "state" in outcome && outcome.state === "client_managed";

const signIn = ({ target, outcome }: Extract<DeviceAttempt, { readonly action: "account connect" }>, names: Names): Deed => {
  const site = "integration" in target ? names.site(target.integration) : "account" in target ? names.siteOf(target.account) : null;
  const to = site === null ? "" : ` to ${site}`;
  if (outcome.kind === "returned" && outcome.state === "connected") return deed("Connected", "connect", accountOn(site));
  if ("attempt" in target) return deed("Cancelled", "cancel", `a sign-in${to}`);
  return deed("Started", "start", `a sign-in${to}`);
};

const own = (words: string): Holder => ({ words, named: null });

const foreign = (named: string | null): Holder => (named === null ? own(activityCopy.unnamedAssistant.inSentence) : { words: quoted(named), named });

const holderOf = (principal: Principal, names: Names): Holder => {
  switch (principal.entry) {
    case "stdio":
      return own(names.assistant(principal.profile));
    case "desktop":
      return own("this app");
    case "tailscale":
      return foreign(names.registration(principal.clientId));
  }
};

const deedOf = (attempt: ListedAttempt, names: Names): Deed => {
  switch (attempt.action) {
    case "settings set":
      if (attempt.target === "autostart") return switched(attempt.wanted, quoted("Open at login"));
      if (attempt.target === "updates") return switched(attempt.wanted, quoted("Update automatically"));
      return deed("Changed", "change", "a setting");
    case "client group":
    case "client recording": {
      const { words, named } = attempt.registration === true ? foreign(names.registration(attempt.target)) : own(names.assistant(attempt.target));
      return switched(attempt.wanted, `${quoted(attempt.action === "client group" ? "Change OwnMCP settings" : "Record tasks on websites")} for ${words}`, named);
    }
    case "client grant": {
      const { words, named } = holderOf(attempt.target, names);
      return deed("Changed", "change", `what ${words} can use`, named);
    }
    case "client remove": {
      const { words, named } = foreign(attempt.target.name ?? null);
      return deed("Removed", "remove", words, named);
    }
    case "client connect":
      return byHand(attempt) ? deed("Showed", "show", `how to connect ${names.program(attempt.target)}`) : deed("Connected", "connect", names.program(attempt.target));
    case "client undo":
      return deed("Disconnected", "disconnect", names.program(attempt.target));
    case "account pause":
      return deed("Paused", "pause", accountOn(names.siteOf(attempt.target)));
    case "account resume":
      return deed("Resumed", "resume", accountOn(names.siteOf(attempt.target)));
    case "account disconnect":
      return deed("Disconnected", "disconnect", accountOn(names.siteOf(attempt.target)));
    case "account label":
      return deed("Renamed", "rename", accountOn(names.siteOf(attempt.target)));
    case "account connect":
      return signIn(attempt, names);
    case "account delete-data":
      return deed("Deleted", "delete", `the data of ${accountOn(names.siteOf(attempt.target))}`);
    case "account delete":
      return deed("Deleted", "delete", `the data ${attempt.files === "delete" ? "and saved files " : ""}of ${accountOn(names.siteOf(attempt.target))}`);
    case "capture delete":
      return deed("Deleted", "delete", attempt.target === null ? "the recordings of a site" : `the recordings of ${accountOn(names.siteOf(attempt.target))}`);
    case "storage reclaim":
      return deed("Cleared", "clear", "temporary files");
    case "storage renew":
      return deed("Started", "start", renewalOf(attempt.target));
    case "first sign-in":
      return deed("Signed in", "sign in", "over the private network");
    case "tailscale route":
      return switched(attempt.wanted, `${quoted("Tailscale HTTPS")}${attempt.by.kind === "owner" && attempt.by.face === "command" ? " on the command line" : ""}`);
  }
};

const endedUnstarted = (attempt: ListedAttempt) => attempt.action === "account connect" && !("attempt" in attempt.target) && attempt.outcome.kind === "returned" && ["cancelled", "expired", "refused"].includes(attempt.outcome.state);

const endOf = (attempt: ListedAttempt): string | null => {
  const { action, outcome } = attempt;
  if (outcome.kind === "unknown" || (action === "client connect" && "state" in outcome && outcome.state === "unresolved")) return activityCopy.unclear;
  if (outcome.kind === "failed" || outcome.kind === "refused" || endedUnstarted(attempt)) return activityCopy.unfinished;
  if (action === "capture delete" && outcome.kind === "returned" && outcome.state === "held") return activityCopy.unfinished;
  return ("held" in outcome && outcome.held.length > 0) || ("remaining" in outcome && outcome.remaining > 0) ? activityCopy.unfinished : null;
};

export const deviceTold = (attempt: DeviceAttempt, names: Names): Told => {
  if (!isListedAttempt(attempt)) return { sentence: activityCopy.unlistedChange, named: null, word: null, result: null };
  const { done, plain, named } = deedOf(attempt, names);
  const word = endOf(attempt);
  return { sentence: word === null ? done : `Tried to ${plain}`, named, word, result: word ?? activityCopy.done };
};
