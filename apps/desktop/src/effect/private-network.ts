import type { RouteObservation, RoutePhase, RouteShown, RouteState } from "@ownmcp.dev/contracts/tailscale";
import { String as Text } from "effect";
import { mac, windows } from "$lib/platform.ts";
import { clock } from "$lib/recovery.ts";
import { momentOf } from "./integration-copy.ts";

const noun = mac ? "Mac" : "device";

const device = `this ${noun}`;

const route = "Tailscale HTTPS";

export const networkCopy = {
  group: "Connections",
  title: "Private network",
  intro: `Assistants on your other computers reach ${device} over Tailscale.`,
  route,
  reach: `While this is on, anyone with a user account on ${device} can also reach your connected accounts.`,
  address: "Address",
  noAddress: "Shows up here when it is ready",
  signIn: "Sign-in",
  signInText: "On your private network, this device uses your Tailscale identity to sign in your assistant without contacting OwnMCP's servers.",
  copyAddress: "Copy the address",
  copyCommand: "Copy the command",
  setUp: "Set up an assistant",
  setUpReady: "Add the address on the other computer",
  setUpLater: "Possible once the address is ready",
  connected: "Connected",
  assistants: "Assistants on your private network",
  guide: "Guide",
  guideText: "What Tailscale needs, and who can reach your accounts",
} as const;

export const detailsCopy = {
  title: "Connection details",
  subtitle: "The last attempt on your private network",
  route: `${route} on ${device}`,
  step: "Step",
  result: "Result",
  time: "Time",
  networks: "Network",
  network: "This network",
} as const;

export const guideAddress = "https://ownmcp.dev/en/docs#tailscale";

const titles: { readonly [S in RouteState]: string } = {
  off: "Off",
  off_unsaved: "Off, but not saved yet",
  unmeasured: "Not available on this system yet",
  needs_app: "Off",
  not_installed: "Tailscale is not installed",
  not_running: "Tailscale is not running",
  signed_out: "Tailscale is signed out",
  needs_approval: "Tailscale waits for an approval",
  tagged: `Tailscale does not know whose ${noun} this is`,
  incomplete: "Tailscale is not ready yet",
  https_off: "HTTPS is off in Tailscale",
  no_permission: "Your user may not change Tailscale",
  port_taken: "Something else uses this address",
  funnel_on: "The internet could reach this address",
  starting: "Starting",
  ready: "Ready",
  stopping: "Turning off",
  unreachable: "The address does not answer",
  connection_unavailable: "Tailscale does not answer",
  sign_ins_pending: "OwnMCP has to end the old sign-ins first",
  sign_ins_unavailable: windows ? "OwnMCP cannot open the list of assistants" : "The list of assistants is locked",
  withdrawal_unverified: "Tailscale may still send to OwnMCP",
};

export const titleOf = (state: RouteState) => titles[state];

const calm: ReadonlySet<RouteState> = new Set(["off", "ready", "unmeasured", "needs_app", "starting", "stopping"]);

export type RouteButton = { readonly kind: "link"; readonly address: string } | { readonly kind: "again"; readonly on: boolean; readonly label: string };

const tryAgain: RouteButton = { kind: "again", on: true, label: "Try again" };

const checkAgain: RouteButton = { kind: "again", on: false, label: "Check again" };

const link = (address: string): RouteButton => ({ kind: "link", address });

const buttonOf = ({ on, state }: RouteShown): RouteButton | null => {
  switch (state) {
    case "not_installed":
      return link("https://tailscale.com/download");
    case "needs_approval":
      return link("https://login.tailscale.com/admin/machines");
    case "https_off":
    case "unreachable":
      return link("https://login.tailscale.com/admin/dns");
    case "no_permission":
      return tryAgain;
    case "withdrawal_unverified":
      return on ? null : checkAgain;
    default:
      return null;
  }
};

const textOf = ({ on, state, next, address }: RouteShown): string | null => {
  switch (state) {
    case "off":
      return `Assistants on your other computers cannot reach ${device}.`;
    case "ready": {
      const name = address === undefined ? undefined : URL.parse(address)?.hostname.split(".")[0];
      return name === undefined ? null : `${Text.capitalize(device)} is ${name} in your Tailscale network.`;
    }
    case "no_permission":
      return `Run this command once in a terminal, then select “${tryAgain.label}”.`;
    case "withdrawal_unverified":
      return on ? `Restart Tailscale on ${device}. OwnMCP goes on by itself.` : `Restart Tailscale on ${device}, then select “${checkAgain.label}”. If Tailscale is no longer installed, you can leave this as it is.`;
    default:
      return next ?? null;
  }
};

export type RouteView = { readonly title: string; readonly text: string | null; readonly acts: boolean; readonly command: string | null; readonly button: RouteButton | null; readonly address: string | null };

export const viewOf = (shown: RouteShown): RouteView => ({
  title: titles[shown.state],
  text: textOf(shown),
  acts: !calm.has(shown.state),
  command: shown.command ?? null,
  button: buttonOf(shown),
  address: shown.state === "ready" ? (shown.address ?? null) : null,
});

export const stillSame = (at: number) => `Checked at ${clock(at)}, still the same.`;

const steps: { readonly [P in RoutePhase]: string } = {
  status: "Checking Tailscale",
  mapping: "Opening the address",
  instance: "Testing the address",
  ready: "Testing the address",
  sign_ins: "Opening the list of assistants",
  withdrawal: "Closing the address",
};

export type Mark = { readonly label: string; readonly dot: "worked" | "failed" | null };

export const unchecked: Mark = { label: "Not checked", dot: null };

export const markOf = (outcome: RouteObservation["outcome"]): Mark => {
  switch (outcome) {
    case "ready":
      return { label: "Worked", dot: "worked" };
    case "withdrawn":
      return { label: "Off", dot: null };
    case "starting":
      return { label: "Starting", dot: null };
    default:
      return { label: "Failed", dot: "failed" };
  }
};

export const factsOf = ({ phase, outcome, at }: RouteObservation, now: number) =>
  [
    [detailsCopy.step, steps[phase]],
    [detailsCopy.result, outcome === "withdrawn" ? "Closed" : titles[outcome]],
    [detailsCopy.time, Text.capitalize(momentOf(at.epochMilliseconds, now))],
  ] as const;

export const networkOf = (captive: RouteShown["captive"]) =>
  captive === "unchecked" ? { text: "OwnMCP looks at it with the first attempt", mark: unchecked.label } : { text: "OwnMCP cannot tell whether it asks for a sign-in page first", mark: "Unknown" };
