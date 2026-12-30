import { Registration } from "@ownmcp.dev/contracts/grant";
import type { RouteState } from "@ownmcp.dev/contracts/tailscale";
import { Schema } from "effect";
import { originOf } from "../checks.ts";
import type { Owner } from "../issuer/binding.ts";

const absent = <S extends Schema.Top>(schema: S) => Schema.optionalKey(Schema.NullOr(schema));

export const StatusDocument = Schema.Struct({
  BackendState: Schema.String,
  Self: absent(Schema.Struct({ ID: absent(Schema.String), UserID: absent(Schema.Number), DNSName: absent(Schema.String), Tags: absent(Schema.Array(Schema.String)) })),
  CurrentTailnet: absent(Schema.Struct({ StableID: absent(Schema.String), MagicDNSEnabled: absent(Schema.Boolean) })),
  CertDomains: absent(Schema.Array(Schema.String)),
  User: absent(Schema.Record(Schema.String, Schema.Struct({ ID: Schema.Number, LoginName: absent(Schema.String) }))),
});

export type StatusDocument = typeof StatusDocument.Type;

const listeners = {
  TCP: absent(Schema.Record(Schema.String, Schema.Struct({ HTTPS: absent(Schema.Boolean), TCPForward: absent(Schema.String) }))),
  Web: absent(Schema.Record(Schema.String, Schema.Struct({ Handlers: absent(Schema.Record(Schema.String, Schema.Struct({ Proxy: absent(Schema.String) }))) }))),
  AllowFunnel: absent(Schema.Record(Schema.String, Schema.Boolean)),
};

export const ServeDocument = Schema.NullOr(Schema.Struct({ ...listeners, Foreground: absent(Schema.Record(Schema.String, Schema.NullOr(Schema.Struct(listeners)))) }));

export type ServeDocument = typeof ServeDocument.Type;

type Listeners = Omit<NonNullable<ServeDocument>, "Foreground">;

export type Confirmed = { readonly owner: Owner; readonly host: string };

export type Blocked = Extract<RouteState, "not_running" | "signed_out" | "needs_approval" | "tagged" | "incomplete" | "https_off">;

const isIssuer = Schema.is(Registration.fields.issuer);

const backendStates: ReadonlyMap<string, Blocked> = new Map([
  ["NeedsLogin", "signed_out"],
  ["NeedsMachineAuth", "needs_approval"],
]);

const given = (text: string | null | undefined) => (text === null || text === undefined || text === "" ? undefined : text);

export const confirmedIn = ({ BackendState, Self, CurrentTailnet, CertDomains, User }: StatusDocument): Confirmed | Blocked => {
  if (BackendState !== "Running") return backendStates.get(BackendState) ?? "not_running";
  if ((Self?.Tags ?? []).length > 0) return "tagged";
  const [device, node, host] = [given(CurrentTailnet?.StableID), given(Self?.ID), given(Self?.DNSName)?.replace(/\.$/, "").toLowerCase()];
  const [user, profile] = Object.entries(User ?? {}).find(([, { ID }]) => ID === Self?.UserID) ?? [];
  const login = given(profile?.LoginName);
  if (device === undefined || node === undefined || user === undefined || login === undefined || host === undefined || !isIssuer(originOf({ host }))) return "incomplete";
  if (CurrentTailnet?.MagicDNSEnabled !== true || !(CertDomains ?? []).includes(host)) return "https_off";
  return { owner: { device, node, user, login, issuer: originOf({ host }) }, host };
};

export const isSameDevice = (one: Owner, other: Owner) => one.device === other.device && one.node === other.node && one.user === other.user;

export const isSameOwner = (one: Owner, other: Owner) => isSameDevice(one, other) && one.login === other.login && one.issuer === other.issuer;

const port = "443";

const setsOf = (document: ServeDocument): ReadonlyArray<Listeners> => (document === null ? [] : [document, ...sessionsOf(document)]);

const sessionsOf = (document: ServeDocument): ReadonlyArray<Listeners> => Object.values(document?.Foreground ?? {}).filter((session) => session !== null);

const sitesOf = ({ Web }: Listeners) => Object.entries(Web ?? {}).filter(([name]) => name.endsWith(`:${port}`));

const listens = (set: Listeners) => Object.hasOwn(set.TCP ?? {}, port) || sitesOf(set).length > 0;

const targetsOf = (set: Listeners) => [given(set.TCP?.[port]?.TCPForward), ...sitesOf(set).flatMap(([, { Handlers }]) => Object.values(Handlers ?? {}).map(({ Proxy }) => given(Proxy)))].filter((target) => target !== undefined);

export const isTaken = (document: ServeDocument) => setsOf(document).some(listens);

export const isPublic = (document: ServeDocument, host: string) => setsOf(document).some(({ AllowFunnel }) => AllowFunnel?.[`${host}:${port}`] === true);

export const isOwn = (document: ServeDocument, host: string, target: string) => {
  const [set, ...others] = setsOf(document).filter(listens);
  if (set === undefined || others.length > 0 || !sessionsOf(document).includes(set)) return false;
  const [site, ...otherSites] = sitesOf(set);
  return set.TCP?.[port]?.HTTPS === true && otherSites.length === 0 && site?.[0] === `${host}:${port}` && Object.keys(site[1].Handlers ?? {}).join() === "/" && targetsOf(set).join() === target;
};

const loopback = /^(?:[a-z+-]+:\/\/)?(?:127\.\d+\.\d+\.\d+|localhost|\[::1\]):(\d+)(?:\/|$)/i;

export const leadsTo = (document: ServeDocument, local: number) => setsOf(document).some((set) => targetsOf(set).some((target) => loopback.exec(target)?.[1] === String(local)));
