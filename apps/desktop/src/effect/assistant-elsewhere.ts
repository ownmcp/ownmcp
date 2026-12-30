import { alias, localClients } from "@ownmcp.dev/actions/clients";
import type { ClientRegistration } from "@ownmcp.dev/actions/registry";
import { commandLine } from "@ownmcp.dev/actions/reports";
import type { RouteShown } from "@ownmcp.dev/contracts/tailscale";
import { titleOf, viewOf } from "./private-network.ts";

export const elsewhereProgram = "claude-code";

const addOver = (address: string) => localClients.flatMap((client) => (client.id === elsewhereProgram ? [client.commands.add.http(address)] : []));

export const elsewhereText = (address: string, noBrowser: boolean) => [...addOver(address), ["claude", "mcp", "login", alias, ...(noBrowser ? ["--no-browser"] : [])]].map(commandLine).join("\n");

const reaches = "Claude Code on another computer reaches";

export type ElsewhereStep = { readonly kind: "ready"; readonly address: string } | { readonly kind: "closed"; readonly title: string; readonly text: string };

const closed = (title: string, text: string): ElsewhereStep => ({ kind: "closed", title, text });

export const elsewhereStep = (shown: RouteShown, device: string): ElsewhereStep => {
  const { address } = viewOf(shown);
  if (address !== null) return { kind: "ready", address };
  switch (shown.state) {
    case "off":
    case "stopping":
    case "off_unsaved":
      return closed("Turn on your private network first", `${reaches} ${device} over your private network. That is off right now.`);
    case "starting":
    case "ready":
      return closed("Your private network is starting", "The first start can take more than a minute. This step goes on by itself.");
    default:
      return closed("Your private network is not ready", `${titleOf(shown.state)}. The next step is on the page Private network.`);
  }
};

const signedInTime = ({ signedInAt }: ClientRegistration) => signedInAt?.epochMilliseconds ?? 0;

export const signedInSince = (registrations: ReadonlyArray<ClientRegistration>, known: ReadonlySet<string> | null, since: number) =>
  registrations
    .filter((entry) => entry.disconnected !== true && entry.signedInAt !== undefined && (signedInTime(entry) > since || known?.has(entry.clientId) === false))
    .toSorted((left, right) => signedInTime(right) - signedInTime(left))[0] ?? null;
