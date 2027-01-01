import { StoreName } from "@ownmcp.dev/contracts/errors";
import type { LimitRow } from "@ownmcp.dev/contracts/settings";
import { type CheckedStore, StoreState, type UsedLimit } from "@ownmcp.dev/contracts/storage";
import { DateTime, Schema } from "effect";
import { YourKeyStore, yourKeyStore } from "$lib/platform.ts";

export type Stores = ReadonlyArray<CheckedStore>;

export const LostStore = Schema.Struct({ store: StoreName, state: StoreState });

export type LostStore = typeof LostStore.Type;

export type Notice = { readonly text: string; readonly again: boolean; readonly way: "without" | "fresh" | "remove" | "newest" | null; readonly lost: ReadonlyArray<LostStore>; readonly about: ReadonlyArray<CheckedStore["store"]> };

type Subject = "journal" | "settings" | "both" | "register" | "registrations";

const backup = `If you have a backup of ${yourKeyStore}, restore it, then try again.`;

const best = "That is the best way, because it keeps your data.";

const missing: Readonly<Record<Subject, string>> = {
  journal: "The record of sent messages and used limits is missing from your device. If you moved the file, put it back, then try again.",
  settings: "The file with your limits and active times is missing from your device. If you moved it or have a backup, put it back, then try again.",
  both: "The files with your limits, your active times and the record of sent messages are missing from your device. If you moved them, put them back, then try again.",
  register: `The file that links your accounts to their sign-ins and saved data is missing from your device. If you moved it or have a backup, quit OwnMCP, put the file back, then open OwnMCP again. ${best}`,
  registrations: "The file with the assistants on your private network is missing from your device. If you moved it, put it back, then try again.",
};

const withoutKey: Readonly<Record<Subject, string>> = {
  journal: `${YourKeyStore} no longer has the key for the record of sent messages and used limits. ${backup}`,
  settings: `${YourKeyStore} no longer has the key for your limits and active times. ${backup}`,
  both: `${YourKeyStore} no longer has the keys for your limits, your active times and the record of sent messages. ${backup}`,
  register: `${YourKeyStore} no longer has the key for the file that links your accounts to their sign-ins and saved data. If you have a backup of ${yourKeyStore}, quit OwnMCP, restore it, then open OwnMCP again.`,
  registrations: `${YourKeyStore} no longer has the key for the assistants on your private network. ${backup}`,
};

const damaged: Readonly<Record<Subject, string>> = {
  journal: "The record of sent messages and used limits is damaged, or its key does not fit.",
  settings: "The file with your limits and active times is damaged, or its key does not fit. If you have a backup of the file, put it back, then try again.",
  both: "The files with your limits, your active times and the record of sent messages are damaged, or their keys do not fit.",
  register: `The file that links your accounts to their sign-ins and saved data is damaged, or its key does not fit. If you have a backup of the file, quit OwnMCP, put it back, then open OwnMCP again. ${best}`,
  registrations: "The file with the assistants on your private network is damaged, or its key does not fit.",
};

const whileRunning: Readonly<Record<Subject, string>> = {
  journal: "The record of sent messages and used limits went missing while OwnMCP was running. Quit OwnMCP. If you moved the file, put it back, then open OwnMCP again.",
  settings: "The file with your limits and active times went missing while OwnMCP was running. Quit OwnMCP. If you moved it or have a backup, put it back, then open OwnMCP again.",
  both: "The files with your limits, your active times and the record of sent messages went missing while OwnMCP was running. Quit OwnMCP. If you moved them, put them back, then open OwnMCP again.",
  register: "The file that links your accounts to their sign-ins and saved data went missing while OwnMCP was running. Quit OwnMCP. If you moved it or have a backup, put it back, then open OwnMCP again.",
  registrations: "The file with the assistants on your private network went missing while OwnMCP was running. Quit OwnMCP. If you moved it, put it back, then open OwnMCP again.",
};

const copy = {
  locked: `${YourKeyStore} is locked. Unlock it, then try again.`,
  malformed: (count: number, names: string) => `${YourKeyStore} has ${count > 1 ? "entries of OwnMCP that are not keys" : "an entry of OwnMCP that is not a key"}, so OwnMCP cannot open ${names}.`,
  mixed: "OwnMCP cannot open the files with your limits, your active times and the record of sent messages. If you moved a file, put it back, then try again.",
  changed: "OwnMCP cannot use a file with your data right now. Quit OwnMCP and open it again.",
  unknown: "Quit OwnMCP and open it again. Your data stays as it is. If you see this again, you can start fresh.",
  registrations: "OwnMCP cannot open the file with the assistants on your private network. Quit OwnMCP and open it again. Your data stays as it is.",
  used: "Every limit counts as used up until it resets.",
  usable: (when: string) => `Assistants can use your accounts again ${when}.`,
  weekly: (when: string) => `Weekly limits reset ${when}.`,
};

export const reasons: Readonly<Record<NonNullable<CheckedStore["reason"]>, string>> = {
  newer_version: "Your data is from a newer version of OwnMCP. Update OwnMCP, then open it again.",
  storage_full: "Your device has no room for the data of OwnMCP. Make space, then try again.",
};

export const signInAgain = "Each assistant on your private network has to sign in again.";

export const ownLimitsGone = "The limits that come with OwnMCP apply again, and assistants can act at any time.";

type ListedStore = CheckedStore & { readonly store: StoreName };

const isListedName = Schema.is(StoreName);

const isListed = (held: CheckedStore): held is ListedStore => isListedName(held.store);

const isRegister = ({ store }: Pick<CheckedStore, "store">) => store === "accounts" || store === "account_list";

const isOfAccounts = ({ store }: Pick<CheckedStore, "store">) => store !== "registrations";

const isOpened = ({ state, restartFirst }: CheckedStore) => state === "ready" && !restartFirst;

const unopened = (stores: Stores | null) => (stores ?? []).filter((held) => !isOpened(held));

export const statesOf = (stores: Stores | null) => unopened(stores).map(({ store, state, reason, restartFirst }) => `${store} ${state} ${reason} ${restartFirst}`).join(", ");

export const allOpen = (stores: Stores | null) => unopened(stores).length === 0;

export const accountsOpen = (stores: Stores | null) => !unopened(stores).some(isOfAccounts);

export const areOpen = (stores: Stores | null, ...names: ReadonlyArray<StoreName>) => unopened(stores).every(({ store }) => !names.some((name) => name === store));

export const limitsOpen = (stores: Stores | null) => areOpen(stores, "journal", "settings", "accounts");

export const subjectOf = (lost: ReadonlyArray<Pick<ListedStore, "store">>): Subject => {
  if (lost.some(isRegister)) return "register";
  const [first] = lost;
  if (lost.length > 1) return "both";
  return first?.store === "settings" || first?.store === "registrations" ? first.store : "journal";
};

export const stateOf = (lost: ReadonlyArray<Pick<CheckedStore, "state">>) => (lost.every(({ state }) => state === lost[0]?.state) ? (lost[0]?.state ?? null) : null);

const lostText = (lost: ReadonlyArray<ListedStore>) => {
  const subject = subjectOf(lost);
  switch (stateOf(lost)) {
    case "missing":
      return missing[subject];
    case "key_missing":
      return withoutKey[subject];
    case null:
      return copy.mixed;
    default:
      return damaged[subject];
  }
};

const data: Readonly<Record<Subject, string>> = {
  journal: "the record of sent messages and used limits",
  settings: "your limits and active times",
  both: "your limits, your active times and the record of sent messages",
  register: "the file that links your accounts to their sign-ins and saved data",
  registrations: "the assistants on your private network",
};

export const dataOf = (lost: ReadonlyArray<LostStore>) => {
  const files = lost.filter((held) => !isRegister(held));
  return [...(files.length < lost.length ? [data.register] : []), ...(files.length > 0 ? [data[subjectOf(files)]] : [])].join(", and ");
};

const lostOf = ({ store, state }: ListedStore): LostStore => ({ store, state });

const isLost = ({ state }: CheckedStore) => state === "missing" || state === "key_missing" || state === "unreadable";

const namesOf = (stores: Stores) => stores.map(({ store }) => store);

const reasonOf = (stores: Stores | null) => (["newer_version", "storage_full"] as const).find((reason) => stores?.some((held) => held.reason === reason)) ?? null;

const goingOn = (reason: ReturnType<typeof reasonOf>) => ({ again: reason === "storage_full", way: reason === "newer_version" ? ("newest" as const) : null });

const unlistedNotice = (closed: Stores): Notice | null => {
  if (closed.length === 0) return null;
  const reason = reasonOf(closed);
  return { text: reason === null ? copy.changed : reasons[reason], ...goingOn(reason), lost: [], about: namesOf(closed) };
};

export const noticeOf = (stores: Stores | null): Notice | null => {
  const closedStores = unopened(stores);
  const all = closedStores.filter(isListed);
  if (all.length === 0) return unlistedNotice(closedStores);
  const ofAccounts = all.filter(isOfAccounts);
  const closed = ofAccounts.length > 0 ? ofAccounts : all;
  const reason = reasonOf(closed);
  if (reason !== null) return { text: reasons[reason], ...goingOn(reason), lost: [], about: namesOf(closed.filter((held) => held.reason === reason)) };
  const restarting = closed.filter(({ restartFirst }) => restartFirst);
  if (restarting.length > 0) return { text: stateOf(restarting) === "missing" ? whileRunning[subjectOf(restarting)] : copy.changed, again: false, way: null, lost: [], about: namesOf(restarting) };
  const locked = closed.filter(({ state }) => state === "locked");
  if (locked.length > 0) return { text: copy.locked, again: true, way: null, lost: [], about: namesOf(locked) };
  const malformed = closed.filter(({ state }) => state === "key_malformed");
  if (malformed.length > 0) return { text: copy.malformed(malformed.length, dataOf(malformed)), again: true, way: "remove", lost: malformed.map(lostOf), about: namesOf(malformed) };
  const register = closed.filter((held) => isRegister(held) && isLost(held));
  if (register.length > 0) return { text: lostText(register.slice(0, 1)), again: false, way: "fresh", lost: [], about: namesOf(register) };
  const renewable = closed.filter(({ canRenew }) => canRenew);
  if (renewable.length > 0) return { text: lostText(renewable), again: true, way: "without", lost: renewable.map(lostOf), about: namesOf(renewable) };
  if (ofAccounts.length === 0) return { text: copy.registrations, again: true, way: null, lost: [], about: namesOf(closed) };
  return { text: copy.unknown, again: true, way: "fresh", lost: [], about: [] };
};

export const explainsList = (stores: Stores | null) => noticeOf(stores)?.about.includes("account_list") === true;

export const hiddenOf = (stores: Stores | null) => {
  if (limitsOpen(stores)) return null;
  const both = !areOpen(stores, "settings");
  const closed = unopened(stores).filter(({ store }) => store === "settings" || (!both && (store === "journal" || store === "accounts")));
  const state = reasonOf(closed) === null ? stateOf(closed) : "unknown";
  return {
    title: both ? "The limits and active times of this account did not load." : "The limits of this account did not load.",
    text: state === "locked" ? "They are stored with your data and come back once it is open." : state !== "missing" ? "OwnMCP cannot open the file it needs for them." : both ? "They are in the missing file." : "OwnMCP needs the missing file for them.",
  };
};

export const sameLost = (left: ReadonlyArray<LostStore>, right: ReadonlyArray<LostStore>) => left.length === right.length && left.every(({ store, state }, at) => store === right[at]?.store && state === right[at].state);

const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "long" });

const dated = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" });

const dayOf = (at: number) => {
  const date = new Date(at);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
};

export const momentText = (at: number, now: number, before = "") => {
  const ahead = dayOf(at) - dayOf(now);
  const day = ahead < 1 ? "today" : ahead === 1 ? "tomorrow" : `${before}${(ahead < 7 ? weekday : dated).format(at)}`;
  return `${day} at ${time.format(at)}`;
};

const latest = (moments: ReadonlyArray<DateTime.Utc>) => (moments.length === 0 ? null : Math.max(...moments.map(DateTime.toEpochMillis)));

export const usedText = (limits: ReadonlyArray<Pick<UsedLimit, "window" | "until">>, now: number) => {
  const daily = latest(limits.flatMap(({ window, until }) => (window === "utcWeek" ? [] : [until])));
  const weekly = latest(limits.flatMap(({ window, until }) => (window === "utcWeek" ? [until] : [])));
  return [copy.used, daily === null ? null : copy.usable(momentText(daily, now, "on ")), weekly === null || (daily !== null && weekly <= daily) ? null : copy.weekly(momentText(weekly, now, "on "))].filter((part) => part !== null).join(" ");
};

const spentIn = (limits: ReadonlyArray<LimitRow>) => limits.flatMap(({ spentReason, window, resetAt }) => (spentReason === "journal_renewed" && resetAt !== null ? [{ window, until: resetAt }] : []));

export const spentUntil = (limit: LimitRow, now: number) => {
  const until = latest(spentIn([limit]).map(({ until }) => until));
  return until === null || until <= now ? null : `Used up until ${momentText(until, now)}`;
};

export const dailySpentUntil = (limits: ReadonlyArray<LimitRow>) => latest(spentIn(limits).flatMap(({ window, until }) => (window === "utcWeek" ? [] : [until])));

const day = 86_400_000;

const renewedOf = (stores: Stores | null, name: StoreName) => {
  const renewedAt = stores?.find(({ store }) => store === name)?.renewedAt ?? null;
  return renewedAt === null ? null : DateTime.toEpochMillis(renewedAt);
};

export const journalIsNew = (stores: Stores | null, now: number) => now - (renewedOf(stores, "journal") ?? -Infinity) < 2 * day;

export const settingsAreNew = (stores: Stores | null, now: number) => now - (renewedOf(stores, "settings") ?? -Infinity) < day;

export const startedOf = (stores: Stores | null, { now, spent, onAccount }: { readonly now: number; readonly spent: number | null; readonly onAccount: boolean }) => {
  const journal = journalIsNew(stores, now) && spent !== null && spent > now;
  const settings = settingsAreNew(stores, now);
  if (!journal && !settings) return now - (renewedOf(stores, "registrations") ?? -Infinity) < day ? { title: "OwnMCP started a new list of assistants", text: signInAgain } : null;
  return {
    title: journal && settings ? "OwnMCP started with new files" : journal ? "OwnMCP started a new record" : "OwnMCP started with new settings",
    text: [
      ...(journal ? [copy.used, copy.usable(momentText(spent, now, "on "))] : []),
      ...(settings ? [journal ? "After that, the limits that come with OwnMCP apply, and assistants can act at any time." : ownLimitsGone, onAccount ? "Set your own limits below, and tell your assistant your active times." : "Open an account to set your own limits."] : []),
    ].join(" "),
  };
};
