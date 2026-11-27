import { catalog } from "@ownmcp/contracts/errors";
import { Schema } from "effect";

export class DesktopAppNotRunning extends Schema.TaggedError<DesktopAppNotRunning>()("DesktopAppNotRunning", {}) {}

export class EngineAlreadyRunning extends Schema.TaggedError<EngineAlreadyRunning>()("EngineAlreadyRunning", { endpoint: Schema.String }) {}

export class EndpointUnsafe extends Schema.TaggedError<EndpointUnsafe>()("EndpointUnsafe", { path: Schema.String, reason: Schema.String }) {}

export class EndpointForeign extends Schema.TaggedError<EndpointForeign>()("EndpointForeign", { endpoint: Schema.String }) {}

export class EndpointUnavailable extends Schema.TaggedError<EndpointUnavailable>()("EndpointUnavailable", { endpoint: Schema.String, reason: Schema.String }) {}

export class OutputUnread extends Schema.TaggedError<OutputUnread>()("OutputUnread", {}) {}

export type EngineError = DesktopAppNotRunning | EngineAlreadyRunning | EndpointUnsafe | EndpointForeign | EndpointUnavailable | OutputUnread;

type Report = { readonly exitCode: number; readonly line: string };

const reports: { readonly [Tag in EngineError["_tag"]]: (error: Extract<EngineError, { readonly _tag: Tag }>) => Report } = {
  DesktopAppNotRunning: () => ({
    exitCode: 3,
    line: `DesktopAppNotRunning (${catalog.DesktopAppNotRunning.code}): ${catalog.DesktopAppNotRunning.summary}`,
  }),
  EngineAlreadyRunning: (error) => ({ exitCode: 4, line: `EngineAlreadyRunning: An engine answers on ${error.endpoint}.` }),
  EndpointUnsafe: (error) => ({ exitCode: 5, line: `EndpointUnsafe: ${error.path} ${error.reason}. The engine changes nothing there.` }),
  EndpointForeign: (error) => ({ exitCode: 6, line: `EndpointForeign: A process of another user serves ${error.endpoint}.` }),
  EndpointUnavailable: (error) => ({ exitCode: 7, line: `EndpointUnavailable: ${error.endpoint}: ${error.reason}` }),
  OutputUnread: () => ({ exitCode: 1, line: "OutputUnread: The client stopped taking the output." }),
};

const reportOf = <Tag extends EngineError["_tag"]>(error: Extract<EngineError, { readonly _tag: Tag }>): Report => reports[error._tag](error);

export const report = (error: EngineError): Report => reportOf(error);
