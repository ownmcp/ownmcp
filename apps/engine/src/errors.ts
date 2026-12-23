import { catalog } from "@ownmcp/contracts/errors";
import { Runtime, Schema } from "effect";

export class DesktopAppNotRunning extends Schema.TaggedError<DesktopAppNotRunning>()("DesktopAppNotRunning", {}) {
  override readonly [Runtime.errorExitCode] = 3;
  override get message() {
    return `DesktopAppNotRunning (${catalog.DesktopAppNotRunning.code}): ${catalog.DesktopAppNotRunning.summary}`;
  }
}

export class EngineAlreadyRunning extends Schema.TaggedError<EngineAlreadyRunning>()("EngineAlreadyRunning", { endpoint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 4;
  override get message() {
    return `EngineAlreadyRunning: An engine answers on ${this.endpoint}.`;
  }
}

export class EngineFenced extends Schema.TaggedError<EngineFenced>()("EngineFenced", { fence: Schema.String, reason: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 4;
  override get message() {
    return `EngineFenced: ${this.fence}: ${this.reason}`;
  }
}

export class EndpointUnsafe extends Schema.TaggedError<EndpointUnsafe>()("EndpointUnsafe", { path: Schema.String, reason: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 5;
  override get message() {
    return `EndpointUnsafe: ${this.path} ${this.reason}. The engine changes nothing there.`;
  }
}

export class EndpointForeign extends Schema.TaggedError<EndpointForeign>()("EndpointForeign", { endpoint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 6;
  override get message() {
    return `EndpointForeign: A process of another user serves ${this.endpoint}.`;
  }
}

export class EndpointUnavailable extends Schema.TaggedError<EndpointUnavailable>()("EndpointUnavailable", { endpoint: Schema.String, reason: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 7;
  override get message() {
    return `EndpointUnavailable: ${this.endpoint}: ${this.reason}`;
  }
}

export class OutputUnread extends Schema.TaggedError<OutputUnread>()("OutputUnread", {}) {
  override readonly [Runtime.errorExitCode] = 1;
  override get message() {
    return "OutputUnread: The client stopped taking the output.";
  }
}

export class EngineNotAnswering extends Schema.TaggedError<EngineNotAnswering>()("EngineNotAnswering", {}) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

export class ResetPending extends Schema.TaggedError<ResetPending>()("ResetPending", {}) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

export class ClientProfileUnknown extends Schema.TaggedError<ClientProfileUnknown>()("ClientProfileUnknown", { profile: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 8;
  override get message() {
    return `ClientProfileUnknown: No client profile is named ${this.profile} on this device. Run ownmcp client connect for this assistant again.`;
  }
}

export class UsageError extends Schema.TaggedError<UsageError>()("UsageError", {}) {
  override readonly [Runtime.errorExitCode] = 2;
  override readonly [Runtime.errorReported] = false;
}

export class EndpointAbsent extends Schema.TaggedError<EndpointAbsent>()("EndpointAbsent", { endpoint: Schema.String }) {}

export class PipeBusy extends Schema.TaggedError<PipeBusy>()("PipeBusy", { endpoint: Schema.String, reason: Schema.String }) {}

export type EngineError = ClientProfileUnknown | DesktopAppNotRunning | EngineAlreadyRunning | EndpointUnsafe | EndpointForeign | EndpointUnavailable | OutputUnread;

export class RecipeRefused extends Schema.TaggedError<RecipeRefused>()("RecipeRefused", { refusals: Schema.Number }) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

export class ClaimsFailed extends Schema.TaggedError<ClaimsFailed>()("ClaimsFailed", { failed: Schema.Number }) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

export class CasesFailed extends Schema.TaggedError<CasesFailed>()("CasesFailed", { failed: Schema.Number }) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}
