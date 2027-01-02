import { clock } from "$lib/recovery.ts";
import { mac } from "$lib/platform.ts";
import type { Known } from "./connecting.ts";
import type { Reached } from "./places.ts";
import { type Failure, isLoading, type Lack } from "./integration-state.ts";

const address = "ownmcp.dev";

export const newestLink = `https://${address}`;

const device = mac ? "Mac" : "device";

const newest = `Get the newest version at ${address}`;

type FailureWords = { readonly title: string; readonly text: string; readonly short: string; readonly updates: boolean };

const tooOld: FailureWords = { title: "This OwnMCP may be too old to get its sites", text: `${newest}, or try again.`, short: "This OwnMCP may be too old", updates: true };

const unusable: FailureWords = {
  title: "OwnMCP got a list of sites it cannot use",
  text: `Try again on another network. If this stays, get the newest version at ${address}.`,
  short: "OwnMCP got a list it cannot use",
  updates: false,
};

export const failures: Readonly<Record<Failure, FailureWords>> = {
  offline: { title: "OwnMCP cannot get the list of sites", text: "Check your internet connection, then try again.", short: "No connection", updates: false },
  gone: tooOld,
  newerRegistry: tooOld,
  expired: {
    title: "The list of sites is too old",
    text: `Check the date on this ${device}, then try again. If the date is right, OwnMCP gets a new list by itself.`,
    short: "The list of sites is too old",
    updates: false,
  },
  clock: {
    title: `The date or time on this ${device} looks wrong`,
    text: "Set the right date and time, then try again. If they are right already, this ends by itself within 14 days.",
    short: `The date or time on this ${device} looks wrong`,
    updates: false,
  },
  storage: {
    title: "OwnMCP cannot save the list of sites",
    text: `Make some space on this ${device}, then try again. If this stays, quit OwnMCP and open it again.`,
    short: "OwnMCP cannot save the list",
    updates: false,
  },
  unanswered: { title: "Getting the list of sites took too long", text: "Try again. If this stays, quit OwnMCP and open it again.", short: "The last check took too long", updates: false },
  refused: unusable,
  invalid: unusable,
};

export const integrationCopy = {
  getting: "Getting the list of sites. This can take a moment.",
  emptyTitle: "There are no sites to connect right now",
  emptyText: "New sites appear here by themselves.",
  settings: "Integration updates",
  check: "Check now",
  update: "Update",
  open: "Open page",
  copy: "Copy link",
  copied: "Copied",
};

const checking = "Checking now";

const installing = "Installing now";

export const lackWords = (lack: Lack, site: string, version: string | null): { readonly title: string; readonly text: string | null } => {
  switch (lack._tag) {
    case "Loading":
      return { title: `Getting ${site} ready`, text: "This can take a moment." };
    case "Failed":
      return { title: `OwnMCP cannot get ${site} right now`, text: lack.failure === null ? null : failures[lack.failure].text };
    case "NeedsUpdate":
      return { title: `${site} needs a newer OwnMCP`, text: `${version === null ? "" : `This ${device} has OwnMCP ${version}. `}${newest}.` };
    case "SwitchedOff":
      return { title: `${site} is switched off for now`, text: "It comes back by itself with its next update." };
  }
};

export const lackSentence = (lack: Lack, site: string, version: string | null) => {
  const { title, text } = lackWords(lack, site, version);
  return text === null ? `${title}.` : `${title}. ${text}`;
};

export const missingSites = (failure: Failure) => `${failures[failure].short}. New sites may be missing.`;

export const pasted = (copied: boolean, site = address) => (copied ? "Paste the link in your browser." : `Copying did not work. Type ${site} in your browser.`);

export const reachedNote = (reached: NonNullable<Reached>) => (reached === "unopened" ? "Your browser did not open. Copy the link instead." : pasted(reached === "copied"));

export const noteOf = ({ checking: runs, checked }: Pick<Known, "checking" | "checked">, reached: Reached, about: "failure" | "switchedOff" | "empty"): string | null => {
  if (runs) return checking;
  if (reached !== null) return reachedNote(reached);
  if (checked === null) return null;
  const time = clock(checked.at);
  if (about === "switchedOff") return `Checked at ${time}, still off`;
  if (about === "empty") return `Checked at ${time}`;
  return checked.same ? `Tried again at ${time}` : null;
};

const dayAndMonth = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" });

export const momentOf = (at: number, now: number) => {
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const day = new Date(at).toDateString();
  const word = day === new Date(now).toDateString() ? "today" : day === yesterday.toDateString() ? "yesterday" : `on ${dayAndMonth.format(at)}`;
  return `${word} at ${clock(at)}`;
};

export type Way = "again" | "check" | "newest" | "update";

type Newer = { readonly label: string; readonly newerVersion: string };

export const newerOf = (sites: Known["sites"]): ReadonlyArray<Newer> => (sites ?? []).flatMap(({ label, newerVersion }) => (newerVersion === undefined ? [] : [{ label, newerVersion }]));

const readyText = (newer: ReadonlyArray<Newer>) => {
  if (newer.length > 2) return `${newer.length} new versions are ready`;
  return `${newer.map(({ label, newerVersion }) => `${label} ${newerVersion}`).join(" and ")} ${newer.length === 1 ? "is" : "are"} ready`;
};

export const lastCheck = (registry: NonNullable<Known["registry"]>, { newer, runs, reached, now }: { readonly newer: ReadonlyArray<Newer>; readonly runs: boolean; readonly reached: Reached; readonly now: number }): { readonly text: string; readonly way: Way; readonly runs: boolean } => {
  const { failure, checkedAt } = registry;
  if (newer.length > 0) return { text: runs ? installing : failure === undefined ? readyText(newer) : `${readyText(newer)}. ${failures[failure].short}.`, way: "update", runs };
  if (runs || isLoading(registry)) return { text: checking, way: "check", runs: true };
  const moment = checkedAt === undefined ? null : momentOf(checkedAt.epochMilliseconds, now);
  if (failure === undefined) return { text: `Checked ${moment}`, way: "check", runs: false };
  const { short, updates } = failures[failure];
  if (updates) return { text: reached === null ? `${short}, get the newest version at ${address}` : reachedNote(reached), way: "newest", runs: false };
  return { text: moment === null ? `${short}, no check has worked yet` : `${short}, last checked ${moment}`, way: "again", runs: false };
};
