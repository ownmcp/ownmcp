import type { ClientRegistration } from "@ownmcp.dev/actions/registry";
import type { Principal } from "@ownmcp.dev/contracts/grant";
import { DateTime, String as Text } from "effect";
import { usedAgo } from "$lib/used.ts";
import { momentOf } from "./integration-copy.ts";

type State = "disconnected" | "signedOut" | "ended" | "unused" | "used";

export const stateOf = ({ disconnected, signedInAt, endsAt, usedAt }: ClientRegistration, now: number): State => {
  if (disconnected === true) return "disconnected";
  if (signedInAt === undefined) return "signedOut";
  if (endsAt !== undefined && endsAt.epochMilliseconds <= now) return "ended";
  return usedAt === undefined ? "unused" : "used";
};

export const principalOf = ({ issuer, clientId, disconnected }: ClientRegistration): Principal | null => (disconnected === true ? null : { entry: "tailscale", issuer, clientId });

const lastOf = ({ usedAt, signedInAt, registeredAt }: ClientRegistration) => {
  const times = [usedAt, signedInAt].flatMap((at) => (at === undefined ? [] : [at.epochMilliseconds]));
  return times.length === 0 ? registeredAt.epochMilliseconds : Math.max(...times);
};

const useOf = ({ usedAt }: ClientRegistration, now: number) => (usedAt === undefined ? "never used" : Text.uncapitalize(usedAgo(DateTime.toDateUtc(usedAt), new Date(now))));

const withoutTime = (moment: string) => (moment.startsWith("on ") ? moment.slice(0, moment.lastIndexOf(" at ")) : moment);

const signedIn = ({ signedInAt, registeredAt }: ClientRegistration, now: number, shown = (moment: string) => moment) =>
  signedInAt === undefined ? `First seen ${shown(momentOf(registeredAt.epochMilliseconds, now))}` : `Signed in ${shown(momentOf(signedInAt.epochMilliseconds, now))}`;

export const signedInLine = (registration: ClientRegistration, now: number) => signedIn(registration, now);

export const usedLine = ({ usedAt }: ClientRegistration, now: number) => (usedAt === undefined ? "Not used yet" : `Used ${momentOf(usedAt.epochMilliseconds, now)}`);

export const listLine = (registration: ClientRegistration, now: number) => {
  switch (stateOf(registration, now)) {
    case "disconnected":
      return `Disconnected, ${useOf(registration, now)}`;
    case "signedOut":
    case "ended":
      return `Signed out, ${useOf(registration, now)}`;
    case "unused":
      return `Not used yet, ${Text.uncapitalize(signedIn(registration, now, withoutTime))}`;
    case "used":
      return Text.capitalize(useOf(registration, now));
  }
};

export const pageLine = (registration: ClientRegistration, now: number) => {
  const state = stateOf(registration, now);
  return `On your private network, ${state === "unused" ? "not used yet" : `${state === "disconnected" ? "disconnected, " : ""}${useOf(registration, now)}`}`;
};

export const groupsOf = <Row extends { readonly registration: ClientRegistration }>(rows: ReadonlyArray<Row>) => {
  const groups = new Map<string, ReadonlyArray<Row>>();
  for (const row of rows.toSorted((left, right) => lastOf(right.registration) - lastOf(left.registration))) groups.set(row.registration.name, [...(groups.get(row.registration.name) ?? []), row]);
  return [...groups].map(([name, entries]) => ({ name, entries }));
};

const thirtyDays = 30 * 24 * 3_600_000;

export const unusedForLong = (entries: ReadonlyArray<ClientRegistration>, now: number) => entries.slice(1).filter((entry) => now - lastOf(entry) > thirtyDays).map(({ clientId }) => clientId);

const reasonOf = (entries: ReadonlyArray<ClientRegistration>, now: number) => {
  if (unusedForLong(entries, now).length > 0) return "OwnMCP selected what was not used in the last 30 days.";
  const used = entries.every(({ usedAt }) => usedAt !== undefined && now - usedAt.epochMilliseconds <= thirtyDays);
  return `Nothing is selected, because ${entries.length === 2 ? "both" : "all"} were ${entries.length === 2 && used ? "used in" : "used or signed in during"} the last 30 days.`;
};

export const noteOf = (entries: ReadonlyArray<ClientRegistration>, now: number) => `${reasonOf(entries, now)} What you remove loses its access at once. It can sign in again while Tailscale HTTPS is on.`;

export const signIns = (count: number) => (count === 1 ? "1 sign-in" : `${count} sign-ins`);
