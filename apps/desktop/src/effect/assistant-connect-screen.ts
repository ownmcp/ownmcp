import { Detected, Setup } from "@ownmcp/actions/clients";
import { Schema } from "effect";
import { type LocalClientId, programOf, type ShownProgram, shownPrograms } from "./assistant-programs.ts";
import { ListedProfile } from "./assistant-state.ts";
import { type Connection, usesOf } from "./assistant-connect-run.ts";

export const Seen = Schema.Struct({ found: Schema.Array(Detected), profiles: Schema.Array(ListedProfile), setup: Setup.fields.clients });

export type Seen = typeof Seen.Type;

type Answered = Extract<Connection, { readonly step: "answered" }>;

type Stopped = Extract<Connection, { readonly step: "stopped" }>;

export type Row = { readonly program: ShownProgram; readonly client: LocalClientId } & ({ readonly state: "free" | "refused" } | { readonly state: "connected"; readonly profile: string });

const registeredIn = ({ setup }: Seen, id: LocalClientId) => setup.filter(({ client }) => programOf(client).id === id).map(({ registration }) => registration);

const connectedAs = (seen: Seen, id: LocalClientId) =>
  registeredIn(seen, id)
    .flatMap((registration) => (registration.state === "valid" ? [registration.profile] : []))
    .find((profile) => seen.profiles.some((held) => held.id === profile && held.disconnected !== true));

export const rowsIn = (seen: Seen): ReadonlyArray<Row> =>
  shownPrograms.flatMap((program): ReadonlyArray<Row> => {
    const profile = connectedAs(seen, program.id);
    const client = program.clients.find((id) => seen.found.some((found) => found.client === id && found.status === "found"));
    if (profile !== undefined) return [{ program, client: client ?? program.id, state: "connected", profile }];
    if (client === undefined || (!program.offered && program.refusal === null)) return [];
    return [{ program, client, state: program.offered ? "free" : "refused" }];
  });

const asksFirst = ({ error }: Stopped) => error._tag === "InputInvalid" && error.paths?.includes("/others") === true;

const profilesIn = (seen: Seen, id: LocalClientId) => registeredIn(seen, id).flatMap((registration) => ("profile" in registration ? [registration.profile] : []));

const givenIn = ({ profiles }: Seen, profile: string) => profiles.find(({ id }) => id === profile)?.programs ?? [];

const othersIn = (seen: Seen, id: LocalClientId, profile: string) =>
  shownPrograms.filter((other) => other.id !== id && (profilesIn(seen, other.id).includes(profile) || other.clients.some((client) => givenIn(seen, profile).includes(client))));

const isUnclear = ({ registration }: Seen["setup"][number]) => registration.state === "unknown" || registration.state === "changed";

const endedWithOthers = (seen: Seen, id: LocalClientId) => {
  const ended = seen.profiles.filter((profile) => profile.disconnected === true && othersIn(seen, id, profile.id).length > 0);
  return ended.length === 1 && !seen.setup.some(isUnclear) ? ended[0]?.id : undefined;
};

const endedOf = (seen: Seen, id: LocalClientId) =>
  [...profilesIn(seen, id), ...seen.profiles.flatMap((held) => (held.programs?.includes(id) ? [held.id] : [])), endedWithOthers(seen, id)].find((profile) => seen.profiles.some((held) => held.id === profile && held.disconnected === true));

export const othersOn = (seen: Seen | null, { client, profile }: Pick<Stopped, "client" | "profile">): { readonly names: ReadonlyArray<string>; readonly more: boolean } => {
  if (seen === null) return { names: [], more: true };
  const { id } = programOf(client);
  const others = othersIn(seen, id, profile ?? endedOf(seen, id) ?? id);
  const unclear = seen.setup.some((held) => isUnclear(held) && programOf(held.client).id !== id && !others.includes(programOf(held.client)));
  return { names: others.map(({ name }) => name), more: unclear || others.length === 0 };
};

const waits = 10 * 60_000;

export type Screen =
  | { readonly kind: "choose" }
  | { readonly kind: "ask"; readonly client: LocalClientId; readonly profile: string | null; readonly running: boolean }
  | { readonly kind: "step"; readonly answer: Answered & { readonly result: Extract<Answered["result"], { readonly state: "client_managed" }> } }
  | { readonly kind: "added" | "opened" | "read"; readonly answer: Answered; readonly silent: boolean };

export const screenOf = (connection: Connection | null, seen: Seen | null, now: number): Screen => {
  if (connection === null) return { kind: "choose" };
  if (connection.step === "connecting") return connection.others ? { kind: "ask", client: connection.client, profile: connection.profile, running: true } : { kind: "choose" };
  if (connection.step === "stopped") return asksFirst(connection) ? { kind: "ask", client: connection.client, profile: connection.profile, running: false } : { kind: "choose" };
  const { result, before, profile, client, at } = connection;
  if (result.state === "unresolved" || result.state === "not_supported") return { kind: "choose" };
  const uses = usesOf(seen?.profiles.find(({ id }) => id === profile));
  if (uses.answeredAt > before.answeredAt) return { kind: "read", answer: connection, silent: false };
  if (uses.usedAt > before.usedAt) return { kind: "opened", answer: connection, silent: false };
  if (result.state === "client_managed" && (seen === null || connectedAs(seen, programOf(client).id) !== profile)) return { kind: "step", answer: { ...connection, result } };
  return { kind: "added", answer: connection, silent: now - at > waits };
};
