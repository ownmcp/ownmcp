import { localClients, type Registration, type Setup } from "@ownmcp.dev/actions/clients";
import { clientList } from "@ownmcp.dev/actions/registry";
import { defaultProfile } from "@ownmcp.dev/contracts/profile";
import { DateTime, Effect, Schema } from "effect";
import type { Html } from "effect/ui/html";
import { usedAgo } from "$lib/used.ts";
import { engine } from "$lib/shell.ts";
import { wordOf } from "./account-state.ts";
import { type LocalClientId, localClientOf, nameOf, programIdOf, shownPrograms, tooOld } from "./assistant-programs.ts";
import { Badge } from "./ui/badge.ts";

export const ListedProfile = clientList.successSchema.fields.profiles.value;

export type ListedProfile = typeof ListedProfile.Type;

type Registered = Setup["clients"][number];

type Named = Extract<Registration, { readonly profile: string }>;

const isNamed = (registration: Registration): registration is Named => "profile" in registration;

const isOf = (profile: ListedProfile) => ({ client }: Registered) => {
  const id = programIdOf(client);
  return profile.programs === undefined ? profile.id === id : profile.programs.includes(id);
};

const heldBy = (profile: ListedProfile, setup: ReadonlyArray<Registered>) => {
  const naming = setup.filter(({ registration }) => isNamed(registration) && registration.profile === profile.id);
  return naming.length > 0 ? naming : setup.filter((held) => !isNamed(held.registration) && isOf(profile)(held));
};

export const Standing = Schema.Literals(["disconnected", "needsSetup", "tooOld", "used", "unused", "waiting", "gone"]);

export type Standing = typeof Standing.Type;

export const standingOf = (profile: ListedProfile, setup: ReadonlyArray<Registered>): Standing => {
  const held = heldBy(profile, setup).map(({ registration }) => registration.state);
  const gone = held.length > 0 && held.every((state) => state === "absent");
  if (profile.disconnected === true) return gone ? "gone" : "disconnected";
  if (held.includes("other_installation")) return "needsSetup";
  if (held.includes("needs_version_after")) return "tooOld";
  if (profile.answeredAt !== undefined) return "used";
  if (profile.usedAt !== undefined) return "unused";
  return gone ? "gone" : held.includes("valid") ? "waiting" : "unused";
};

export const Silent = Schema.Struct({ waits: Schema.Literals(["connect", "undo"]), folder: Schema.String });

export type Silent = typeof Silent.Type;

export const silentOf = (profile: ListedProfile, setup: ReadonlyArray<Registered>): Silent | null => {
  for (const { registration } of heldBy(profile, setup)) {
    if (registration.state === "not_answering") return { waits: registration.waits, folder: registration.destination.replace(/[\\/][^\\/]*$/u, "") };
  }
  return null;
};

export const silentLines = (profile: ListedProfile, { waits, folder }: Silent) => ({
  reason: `The folder of ${nameOf(profile)}'s settings does not answer`,
  next: waits === "undo" ? [`OwnMCP removes its entry there when `, folder, ` answers again.`] : [`OwnMCP checks the connection when `, folder, ` answers again.`],
} as const);

export const isListed = (profile: ListedProfile, standing: Standing) => (profile.id === defaultProfile ? profile.usedAt !== undefined : standing !== "gone");

const lastUse = ({ answeredAt }: ListedProfile, now: number) => usedAgo(answeredAt === undefined ? undefined : DateTime.toDateUtc(answeredAt), new Date(now));

const standingLine = (profile: ListedProfile, standing: Standing, now: number) => {
  switch (standing) {
    case "disconnected":
      return wordOf("disconnected");
    case "gone":
      return profile.disconnected === true ? wordOf("disconnected") : lastUse(profile, now);
    case "tooOld":
      return tooOld;
    case "waiting":
      return `Waiting for ${nameOf(profile)} to reopen`;
    case "needsSetup":
    case "used":
    case "unused":
      return lastUse(profile, now);
  }
};

const inside = (line: string) => `${line.slice(0, 1).toLowerCase()}${line.slice(1)}`;

export const useLine = (profile: ListedProfile, standing: Standing, now: number, setup: string | null) => {
  const how = profile.id === defaultProfile ? "Set up by hand" : setup;
  const line = standingLine(profile, standing, now);
  return how === null ? line : `${how}, ${inside(line)}`;
};

export const SetupBadge = <Msg>(h: Html.H<Msg>) => Badge(h, { variant: "outline" }).children(h.span.class("size-1.5 rounded-full bg-destructive").attr("aria-hidden", "true"), "Needs setup");

const isProgram = (id: string): id is LocalClientId => shownPrograms.some((program) => program.id === id);

export const clientOf = (profile: ListedProfile, setup: ReadonlyArray<Registered>): LocalClientId | null => localClientOf(heldBy(profile, setup)[0]?.client ?? "") ?? [...(profile.programs ?? []), profile.id].find(isProgram) ?? null;

export const wayBack = (profile: ListedProfile, client: LocalClientId | null) => {
  if (profile.connectionEndedAt === undefined) return null;
  if (profile.id === defaultProfile) return "If OwnMCP is missing in this assistant, quit the assistant and open it again.";
  const name = nameOf(profile);
  return localClients.find(({ id }) => id === client)?.back ?? `If OwnMCP is missing in ${name}, quit ${name} and open it again.`;
};

export const readAssistants = Effect.scoped(
  Effect.flatMap(engine, (client) => Effect.flatMap(client["client list"]({ profilesOnly: true }), ({ profiles }) => Effect.map(client["client setup"]({}), ({ clients }) => ({ profiles, setup: clients })))),
);
