import { Detected, Setup } from "@ownmcp.dev/actions/clients";
import type { ClosedProfile } from "@ownmcp.dev/contracts/profile";
import { Schema } from "effect";
import { type LocalClientId, programIdOf, programOf, type ShownProgram, shownPrograms } from "./assistant-programs.ts";
import { ListedProfile } from "./assistant-state.ts";
import { type Connection, isExtension, usesOf } from "./assistant-connect-run.ts";

export const Seen = Schema.Struct({ found: Schema.Array(Detected), profiles: Schema.Array(ListedProfile), setup: Setup.fields.clients });

export type Seen = typeof Seen.Type;

type Answered = Extract<Connection, { readonly step: "answered" }>;

export type Row = { readonly program: ShownProgram; readonly client: LocalClientId } & ({ readonly state: "free" | "refused" } | { readonly state: "connected"; readonly profile: string });

const connectedAs = (seen: Seen, id: LocalClientId) =>
  seen.setup
    .flatMap(({ client, registration }) => (programIdOf(client) === id && registration.state === "valid" ? [registration.profile] : []))
    .find((profile) => seen.profiles.some((held) => held.id === profile && held.disconnected !== true));

export const rowsIn = (seen: Seen): ReadonlyArray<Row> =>
  shownPrograms.flatMap((program): ReadonlyArray<Row> => {
    const profile = connectedAs(seen, program.id);
    const client = program.clients.find((id) => seen.found.some((found) => found.client === id && found.status === "found"));
    if (profile !== undefined) return [{ program, client: client ?? program.id, state: "connected", profile }];
    if (client === undefined || (!program.offered && program.refusal === null)) return [];
    return [{ program, client, state: program.offered ? "free" : "refused" }];
  });

export const questionIn = (connection: Connection) => {
  if (connection.step === "connecting") return connection.confirmed ?? undefined;
  return connection.step === "stopped" && connection.error._tag === "InputInvalid" ? connection.error.profile : undefined;
};

const isShared = ({ profiles, setup }: Seen, id: LocalClientId, profile: string) =>
  profiles.some((held) => held.id === profile && held.programs?.some((other) => other !== id) === true) ||
  setup.some(({ client, registration }) => "profile" in registration && registration.profile === profile && programIdOf(client) !== id);

const waits = 10 * 60_000;

export type Screen =
  | { readonly kind: "choose" }
  | { readonly kind: "ask"; readonly client: LocalClientId; readonly question: ClosedProfile; readonly running: boolean }
  | { readonly kind: "step"; readonly answer: Answered & { readonly result: Extract<Answered["result"], { readonly state: "client_managed" }> } }
  | { readonly kind: "added" | "opened" | "read"; readonly answer: Answered; readonly silent: boolean };

export const screenOf = (connection: Connection | null, seen: Seen | null, now: number): Screen => {
  if (connection === null) return { kind: "choose" };
  if (connection.step !== "answered") {
    const question = questionIn(connection);
    return question === undefined ? { kind: "choose" } : { kind: "ask", client: connection.client, question, running: connection.step === "connecting" };
  }
  const { result, before, profile, client, confirmed, at } = connection;
  if (result.state === "unresolved" || result.state === "not_supported") return { kind: "choose" };
  const { id } = programOf(client);
  const uses = usesOf(seen?.profiles.find((held) => held.id === profile));
  const shared = confirmed !== null || (seen !== null && isShared(seen, id, profile));
  if (!shared && uses.answeredAt > before.answeredAt) return { kind: "read", answer: connection, silent: false };
  if (!shared && uses.usedAt > before.usedAt) return { kind: "opened", answer: connection, silent: false };
  if (result.state === "client_managed" && (seen === null || connectedAs(seen, id) !== profile)) return { kind: "step", answer: { ...connection, result } };
  return { kind: "added", answer: connection, silent: !isExtension(result) && uses.usedAt <= before.usedAt && now - at > waits };
};
