import { Schema, String as Text } from "effect";

export const RouteState = Schema.Literals([
  "off",
  "off_unsaved",
  "unmeasured",
  "needs_app",
  "not_installed",
  "not_running",
  "signed_out",
  "needs_approval",
  "tagged",
  "incomplete",
  "https_off",
  "no_permission",
  "port_taken",
  "funnel_on",
  "starting",
  "ready",
  "stopping",
  "unreachable",
  "connection_unavailable",
  "sign_ins_pending",
  "sign_ins_unavailable",
  "withdrawal_unverified",
]);

export type RouteState = typeof RouteState.Type;

const unlocking = (store: string) => ({ ends: `Unlock the ${store}, so that OwnMCP can end them.`, opens: `Unlock the ${store}. OwnMCP goes on by itself.` });

const deviceWords = {
  darwin: { device: "this Mac", ...unlocking("keychain of this Mac") },
  linux: { device: "this device", ...unlocking("keyring of this device") },
  win32: { device: "this device", ends: "OwnMCP ends them as soon as it can read its key from Credential Manager.", opens: "OwnMCP tries again by itself." },
} as const;

export const reachOn = (system: keyof typeof deviceWords) => `While this is on, anyone with a user account on ${deviceWords[system].device} can also reach your connected accounts.`;

export const nextStepsOn = (system: keyof typeof deviceWords): { readonly [S in RouteState]: string | null } => {
  const { device, ends, opens } = deviceWords[system];
  return {
    off: null,
    off_unsaved: `The address is closed, but OwnMCP could not save that. If it restarts first, the address opens again. Check that ${device} has free space. OwnMCP tries again every minute.`,
    unmeasured: "This version of OwnMCP does not offer the private network address on this system yet. Update OwnMCP when a version offers it.",
    needs_app: "Open the OwnMCP app, which starts the engine that can hold this address, then switch it on there or run the command again.",
    not_installed: `Install Tailscale on ${device} and sign in to it. OwnMCP goes on by itself.`,
    not_running: `Start Tailscale on ${device}. OwnMCP goes on by itself.`,
    signed_out: `Sign in to Tailscale on ${device}. OwnMCP goes on by itself.`,
    needs_approval: `Approve ${device} in the Tailscale admin console. OwnMCP goes on by itself.`,
    tagged: `${Text.capitalize(device)} belongs to a tag in Tailscale and to no person. Sign it in to Tailscale as a person. OwnMCP goes on by itself.`,
    incomplete: `Tailscale does not name ${device} and its owner yet. Wait a minute, then restart Tailscale. OwnMCP goes on by itself.`,
    https_off: "Turn on MagicDNS and HTTPS certificates on the DNS page of the Tailscale admin console. OwnMCP goes on by itself.",
    no_permission: "Your user may not change Tailscale. Run this command once, then switch the address on again.",
    port_taken: `Tailscale already sends this address to something else on ${device}. This command shows what it is. Turn it off there. OwnMCP goes on by itself.`,
    funnel_on: `Tailscale Funnel is on for ${device}. Turn Funnel off for port 443. OwnMCP goes on by itself.`,
    starting: "Wait. The first start can take more than a minute, because Tailscale fetches a certificate.",
    ready: null,
    stopping: "The address is closed. OwnMCP checks that Tailscale sends nothing to it any more.",
    unreachable: `Check the internet connection of ${device}. Then check that MagicDNS and HTTPS certificates are on in the Tailscale admin console. OwnMCP tries again by itself.`,
    connection_unavailable: `Check that Tailscale runs on ${device}. OwnMCP tries again by itself.`,
    sign_ins_pending: `Another program may have received the sign-ins of your assistants. ${ends} It goes on by itself, and your assistants then sign in again. If this stays, run this command.`,
    sign_ins_unavailable: `The address stays closed until OwnMCP can open the list of your assistants. ${opens} If this stays, run this command.`,
    withdrawal_unverified: `Tailscale may still send to OwnMCP. Restart Tailscale on ${device}. With the address off, switch it off once more after that. If Tailscale is no longer installed, you can leave this as it is.`,
  };
};

export const stepCommands: { readonly [S in RouteState]?: string } = {
  no_permission: "sudo tailscale set --operator=$USER",
  port_taken: "tailscale serve status",
  sign_ins_pending: "ownmcp storage check",
  sign_ins_unavailable: "ownmcp storage check",
};

export const RoutePhase = Schema.Literals(["status", "mapping", "instance", "sign_ins", "ready", "withdrawal"]);

export type RoutePhase = typeof RoutePhase.Type;

export const RouteObservation = Schema.Struct({
  task: Schema.Literal("tailscale route"),
  route: Schema.Literal("private_network"),
  destination: Schema.Literal("Tailscale HTTPS on this device"),
  phase: RoutePhase,
  outcome: Schema.Union([RouteState, Schema.Literal("withdrawn")]),
  at: Schema.DateTimeUtcFromString,
});

export type RouteObservation = typeof RouteObservation.Type;

export const CaptiveNetwork = Schema.Literals(["unknown", "unchecked"]);

export const RouteChange = Schema.Struct({ on: Schema.Boolean });

export type RouteChange = typeof RouteChange.Type;

export const RouteShown = Schema.Struct({
  on: Schema.Boolean,
  warning: Schema.optionalKey(Schema.String),
  state: RouteState,
  next: Schema.optionalKey(Schema.String),
  command: Schema.optionalKey(Schema.String),
  address: Schema.optionalKey(Schema.String),
  observation: Schema.optionalKey(RouteObservation),
  captive: CaptiveNetwork,
});

export type RouteShown = typeof RouteShown.Type;
