import { Schema } from "effect";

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

export const nextSteps: { readonly [S in RouteState]: string | null } = {
  off: null,
  off_unsaved: "The address is closed, but OwnMCP could not save that. If OwnMCP starts again before it can, the address opens again. Check that this device has free space and that OwnMCP can write to its data folder. OwnMCP tries again every minute.",
  unmeasured: "This version of OwnMCP does not offer the private network address on this system yet. Update OwnMCP when a version offers it.",
  needs_app: "Open the OwnMCP app, which starts the engine that can hold this address, then switch it on there or run the command again.",
  not_installed: "Install Tailscale on this device and sign in to it. OwnMCP goes on by itself.",
  not_running: "Start Tailscale on this device. OwnMCP goes on by itself.",
  signed_out: "Sign in to Tailscale on this device. OwnMCP goes on by itself.",
  needs_approval: "Approve this device in the Tailscale admin console. OwnMCP goes on by itself.",
  tagged: "This device belongs to a tag in Tailscale and to no person. Sign it in to Tailscale as a person. OwnMCP goes on by itself.",
  incomplete: "Tailscale does not name the network, the device and its owner completely. Wait a minute, then restart Tailscale. OwnMCP goes on by itself.",
  https_off: "Turn on MagicDNS and HTTPS certificates on the DNS page of the Tailscale admin console. OwnMCP goes on by itself.",
  no_permission: "Your user is not allowed to change Tailscale Serve. Run `sudo tailscale set --operator=$USER`, then switch the address on again.",
  port_taken: "Tailscale Serve already uses port 443 of this device for something else, and OwnMCP leaves it as it is. `tailscale serve status` shows it. OwnMCP goes on by itself once it is removed.",
  funnel_on: "Tailscale Funnel would open this address to the internet. Turn Funnel off for port 443. OwnMCP goes on by itself.",
  starting: "Wait. The first start can take more than a minute, because Tailscale fetches a certificate.",
  ready: null,
  stopping: "Wait. OwnMCP has closed the address and checks that Tailscale Serve stopped forwarding to it.",
  unreachable: "The address did not answer with this OwnMCP. Check MagicDNS, the HTTPS certificates and the network connection of this device. OwnMCP tries again by itself.",
  connection_unavailable: "Tailscale gave no usable answer. Check that Tailscale runs on this device. OwnMCP tries again by itself.",
  sign_ins_pending: "OwnMCP has to end the sign-ins of the assistants on the private network first, because another program may have received them. Unlock the keychain or keyring of this device. OwnMCP goes on by itself. If this stays, run `ownmcp storage check`.",
  sign_ins_unavailable: "The address is closed until OwnMCP can open its list of signed-in assistants. Unlock the keychain or keyring of this device, then OwnMCP goes on by itself. If this stays, run `ownmcp storage check`.",
  withdrawal_unverified: "OwnMCP cannot confirm that Tailscale Serve stopped forwarding to it. Restart Tailscale on this device. With the switch off, then switch it off once more. If Tailscale is no longer installed, nothing forwards to OwnMCP and you can leave this as it is.",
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
  state: RouteState,
  next: Schema.optionalKey(Schema.String),
  address: Schema.optionalKey(Schema.String),
  observation: Schema.optionalKey(RouteObservation),
  captive: CaptiveNetwork,
});

export type RouteShown = typeof RouteShown.Type;
