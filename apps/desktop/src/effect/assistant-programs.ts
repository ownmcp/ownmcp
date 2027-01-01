import { editorRefusal, isOffered, localClients, type System } from "@ownmcp.dev/actions/clients";
import { qualifiedOperations } from "@ownmcp.dev/actions/qualified";
import type { ClientProfile } from "@ownmcp.dev/actions/registry";
import { defaultProfile } from "@ownmcp.dev/contracts/profile";
import { mac } from "$lib/platform.ts";

export type LocalClientId = (typeof localClients)[number]["id"];

type Program = { readonly clients: readonly [LocalClientId, ...LocalClientId[]]; readonly about: string; readonly refusal: string | null };

const system: System = mac ? "darwin" : navigator.userAgent.includes("Windows") ? "win32" : "linux";

const coding = "For coding";

export const tooOld = "Its terminal version is too old for OwnMCP";

const programs: ReadonlyArray<Program> = [
  { clients: ["claude-code"], about: coding, refusal: null },
  { clients: ["codex-cli", "codex-desktop"], about: coding, refusal: null },
  { clients: ["antigravity-cli", "antigravity-desktop"], about: coding, refusal: null },
  { clients: ["claude-desktop"], about: "Desktop app", refusal: "OwnMCP does not work with the Claude app yet" },
  { clients: ["grok-build"], about: coding, refusal: editorRefusal },
  { clients: ["grok-terminal"], about: coding, refusal: tooOld },
];

export type ShownProgram = Program & { readonly id: LocalClientId; readonly name: string; readonly offered: boolean };

export type Named = Pick<ClientProfile, "id" | "label">;

export const localClientOf = (id: string) => localClients.find((client) => client.id === id)?.id;

export const nameOf = ({ id, label }: Named) => localClients.find((client) => client.id === id)?.name ?? label ?? (id === defaultProfile ? "Assistant without a name" : id);

export const shownPrograms: ReadonlyArray<ShownProgram> = programs.map((program) => ({
  ...program,
  id: program.clients[0],
  name: nameOf({ id: program.clients[0] }),
  offered: program.clients.some((client) => isOffered(qualifiedOperations, client, system)),
}));

export const offeredPrograms = shownPrograms.filter(({ offered }) => offered);

const shownProgramOf = (client: string) => shownPrograms.find(({ clients }) => clients.some((id) => id === client));

export const programIdOf = (client: string): string => shownProgramOf(client)?.id ?? client;

export const programOf = (client: LocalClientId): ShownProgram => shownProgramOf(client) ?? { clients: [client], about: coding, refusal: null, id: client, name: nameOf({ id: client }), offered: false };
