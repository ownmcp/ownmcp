import type { Bridge } from "@ownmcp.dev/bridge-sdk";
import type { ToolResultError } from "@ownmcp.dev/contracts/errors";
import type { IntegrationAction } from "@ownmcp.dev/contracts/grant";
import { SessionExecutor } from "@ownmcp.dev/core/executor";
import { grantDenied } from "@ownmcp.dev/core/grant";
import type { RoleReservation } from "@ownmcp.dev/core/journal";
import { makeSession, type Operation, type ReadFailure, type ReadOperation } from "@ownmcp.dev/core/kernel";
import type { ReadTool, ToolDefinition, WriteTool } from "@ownmcp.dev/core/tool";
import { DateTime, Effect, Layer, Result, Schema, SchemaRepresentation } from "effect";
import { type Answering, openKindsIn } from "../kinds.ts";
import { InstalledBridges, type Provider, type WriteAt } from "../offered.ts";
import type { RecipeLimits } from "../settings.ts";
import { BridgeConnections, bridgeLease, effectIn, entitiesIn } from "./host.ts";
import { Written } from "./outcomes.ts";
import { FoundPost } from "./reconcile.ts";

type Json = Schema.Json;

type Content = Schema.JsonObject;

export type Cost = { readonly class: string; readonly route: string; readonly weight: number };

export type BridgeReadTool = {
  readonly definition: Omit<ReadTool, "view">;
  readonly entities: IntegrationAction["entities"];
  readonly read: { readonly operation: string; readonly input: (content: Content) => Json; readonly output?: (answer: Json) => Json };
};

export type BridgeWriteTool = {
  readonly definition: Omit<WriteTool, "output" | "journaled">;
  readonly entities: IntegrationAction["entities"];
  readonly before?: { readonly operation: string; readonly input: (content: Content) => Json; readonly optional?: true };
  readonly write: { readonly operation: string; readonly input: (content: Content, before: Json | undefined) => Json };
  readonly after?: { readonly operation: string; readonly input: (content: Content, written: Json) => Json };
};

export type BridgeTool = BridgeReadTool | BridgeWriteTool;

export type BridgeIntegration = {
  readonly id: string;
  readonly name: string;
  readonly logo: string;
  readonly bridge: Pick<Bridge, "capabilities">;
  readonly limits: RecipeLimits;
  readonly costs: { readonly [operation: string]: Cost };
  readonly tools: ReadonlyArray<BridgeTool>;
};

const isWrite = (tool: BridgeTool): tool is BridgeWriteTool => "write" in tool;

type Step = { readonly role: string; readonly operation: string; readonly effect: "read" | "write" };

const stepsOf = (tool: BridgeTool): readonly [Step, ...ReadonlyArray<Step>] => {
  if (!isWrite(tool)) return [{ role: "operation", operation: tool.read.operation, effect: "read" }];
  const { before, write, after } = tool;
  return [
    { role: "write", operation: write.operation, effect: "write" },
    ...(before === undefined ? [] : [{ role: "before", operation: before.operation, effect: "read" } as const]),
    ...(after === undefined ? [] : [{ role: "after", operation: after.operation, effect: "read" } as const]),
  ];
};

const originOf = (id: string) => `bridge:${id}`;

const costIn = ({ costs }: BridgeIntegration, operation: string) => (Object.hasOwn(costs, operation) ? costs[operation] : undefined);

const refusalOf = (integration: BridgeIntegration, tool: BridgeTool): string | undefined => {
  const { bridge, limits } = integration;
  for (const { operation, effect } of stepsOf(tool)) {
    if (effectIn(bridge.capabilities, operation) !== effect) return `calls ${operation} in the tool ${tool.definition.name}, and its capabilities declare no such ${effect}`;
    const cost = costIn(integration, operation);
    if (cost === undefined || !Object.hasOwn(limits.classes, cost.class) || !Object.hasOwn(limits.routes, cost.route)) return `declares no limits for ${operation} of the tool ${tool.definition.name}`;
  }
  return undefined;
};

const takesObject = ({ definition }: BridgeTool) => {
  const read = Result.try(() => {
    const document = Schema.toJsonSchemaDocument(definition.input, { onExcessProperty: "error" });
    SchemaRepresentation.fromJsonSchemaDocument(document);
    return document.schema["type"] === "object";
  });
  return Result.isSuccess(read) && read.success;
};

const findingOf = (tool: string, request: string): BridgeReadTool => ({
  definition: { name: tool, description: "", input: Schema.Struct({}), output: FoundPost, annotations: { readOnlyHint: true, openWorldHint: true } },
  entities: [],
  read: { operation: "findPost", input: () => ({ request }) },
});

const lookupRefusalOf = (integration: BridgeIntegration, tool: BridgeTool) =>
  isWrite(tool) && tool.write.operation === "post" && effectIn(integration.bridge.capabilities, "findPost") === "read" ? refusalOf(integration, findingOf(tool.definition.name, "")) : undefined;

const offerRefusalOf = (integration: BridgeIntegration, tool: BridgeTool) => refusalOf(integration, tool) ?? lookupRefusalOf(integration, tool) ?? (takesObject(tool) ? undefined : `takes no JSON object as the input of the tool ${tool.definition.name}`);

const inHost = Effect.flatMap(SessionExecutor, ({ host }) => (host === undefined ? Effect.die(new Error("The session of a bridge has no host.")) : Effect.succeed(host)));

const reading = (operation: string, input: Json) => Effect.flatMap(inHost, (host) => host.read({ operation, input }));

const writing = (operation: string, input: Json) => Effect.flatMap(inHost, (host) => host.write({ operation, input }));

const saysNothing = (failure: ReadFailure) => failure._tag === "ReplyLost" || failure._tag === "UpstreamChanged" || (failure._tag === "ProofFailed" && failure.failure._tag === "Rejected" && failure.failure.error === "RequestDenied");

const planOf = (integration: BridgeIntegration, tool: BridgeTool): readonly [RoleReservation, ...ReadonlyArray<RoleReservation>] => {
  const steps = stepsOf(tool);
  const reserved = ({ role, operation }: Step): RoleReservation => {
    const cost = costIn(integration, operation);
    if (cost === undefined) throw new Error(`The integration ${integration.id} declares no limits for ${operation}.`);
    const times = steps.filter((step) => step.operation === operation).length;
    return { role, operation, ...cost, multiplicity: times, attempts: times, handoffs: times, unit: "call" };
  };
  const [first, ...rest] = steps;
  return [reserved(first), ...rest.filter(({ operation }, at) => rest.findIndex((step) => step.operation === operation) === at).map(reserved)];
};

const operationOf = (integration: BridgeIntegration, tool: BridgeTool, account: string, busy: BridgeConnections["busy"]): Operation => {
  const plan = planOf(integration, tool);
  const [primary] = plan;
  const shared = {
    operation: primary.operation,
    origin: originOf(integration.id),
    class: primary.class,
    route: primary.route,
    weight: primary.weight,
    plan,
    bounds: { requests: 0, calls: plan.reduce((total, { attempts }) => total + attempts, 0), operations: Object.fromEntries(plan.map(({ operation, attempts }) => [operation, attempts])) },
    screen: (): Result.Result<void, ToolResultError> => {
      const full = busy(account);
      return full === undefined ? Result.void : Result.fail({ _tag: "DeviceBusy", until: DateTime.makeUnsafe(full.until), untilOrigin: full.untilOrigin });
    },
    spent: (performed: ReadonlyMap<string, number>) => {
      const classes: Record<string, number> = {};
      for (const { role, class: name, weight } of plan) classes[name] = (classes[name] ?? 0) + weight * (performed.get(role) ?? 0);
      return classes;
    },
  };
  if (!isWrite(tool)) {
    const { operation, input, output = (answer) => answer } = tool.read;
    return { ...shared, effect: "read", output: tool.definition.output, read: (content) => Effect.map(reading(operation, input(content as Content)), (answer) => ({ value: output(answer) })) };
  }
  const { before, write, after } = tool;
  return {
    ...shared,
    effect: "write",
    output: Written,
    needs: () => stepsOf(tool).map(({ operation }) => operation),
    write: (content, handoff) =>
      Effect.gen(function* () {
        const looked = before === undefined ? Effect.succeed(undefined) : reading(before.operation, before.input(content));
        const found = yield* Effect.catchIf(looked, (failure) => before?.optional === true && saysNothing(failure), () => Effect.succeed(undefined));
        let written: Json = null;
        const answer = yield* handoff(Effect.tap(Effect.suspend(() => writing(write.operation, write.input(content, found))), (value) => Effect.sync(() => void (written = value))));
        if (after !== undefined) yield* Effect.suspend(() => reading(after.operation, after.input(content, written)));
        return answer;
      }),
  };
};

const lookupIn = (integration: BridgeIntegration, { busy }: BridgeConnections, { tool, account, attempt }: WriteAt): ReadOperation | undefined => {
  const wrote = integration.tools.find(({ definition }) => definition.name === tool);
  const finding = findingOf(tool, attempt);
  if (wrote === undefined || !isWrite(wrote) || wrote.write.operation !== "post" || refusalOf(integration, finding) !== undefined) return undefined;
  const operation = operationOf(integration, finding, account, busy);
  return operation.effect === "read" ? operation : undefined;
};

const definitionOf = (tool: BridgeTool): ToolDefinition => (isWrite(tool) ? { ...tool.definition, output: Written, journaled: true } : tool.definition);

const effectOf = (tool: BridgeTool) => (isWrite(tool) ? "write" : "read");

const answeringOf = ({ bridge: { capabilities }, tools }: BridgeIntegration): Answering => {
  const returned = new Map(tools.flatMap((tool) => (isWrite(tool) ? [] : [[tool.definition.name, entitiesIn(capabilities, tool.read.operation)] as const])));
  return { returned, stored: [...new Set([...returned.values()].flat())].map((entity) => ({ digest: null, entity, rows: [] })) };
};

const behind = new WeakMap<Provider, { readonly integration: BridgeIntegration; readonly connections: BridgeConnections }>();

const denied: ToolResultError = { _tag: "RequestDenied" };

const bridgeSession: Provider["session"] = (_, ...opened) =>
  Effect.map(makeSession(...opened), (dispatcherOf) => (provider, { account }) => {
    const held = behind.get(provider);
    if (held === undefined) return Effect.die(new Error(`The session of ${account} runs a bridge, and ${provider.id} is none.`));
    const { integration, connections } = held;
    return Effect.succeed({
      lookUp: (tool, lookup) => dispatcherOf(() => Effect.succeed(lookup)).dispatch({ tool, input: {} }),
      ...dispatcherOf((name) => {
        const tool = integration.tools.find(({ definition }) => definition.name === name);
        if (tool === undefined) return Effect.fail(grantDenied);
        return refusalOf(integration, tool) === undefined ? Effect.succeed(operationOf(integration, tool, account, connections.busy)) : Effect.fail(denied);
      }),
    });
  });

export const bridgeProvider = (integration: BridgeIntegration, connections: BridgeConnections): Provider => {
  const { id, name, logo, bridge, limits, tools } = integration;
  const answering = answeringOf(integration);
  const provider: Provider = {
    id,
    name,
    logo,
    auth: "steps",
    limits,
    tools: tools.map((tool) => ({ name: tool.definition.name, effect: effectOf(tool), integration: id })),
    offer: () => {
      const refused = tools.map((tool) => offerRefusalOf(integration, tool)).find((reason) => reason !== undefined);
      return refused === undefined ? Result.succeed(tools.map(definitionOf)) : Result.fail(refused);
    },
    lookup: (write) => lookupIn(integration, connections, write),
    session: bridgeSession,
    leaseOf: (_, account) => bridgeLease(bridge, connections, account),
    withView: (definition) => definition,
    refusedViews: () => [],
    actions: Effect.sync(() => tools.map((tool) => ({ name: tool.definition.name, effect: effectOf(tool), origins: [originOf(id)], entities: tool.entities }))),
    openKinds: (current, account) => openKindsIn(current, account, answering),
  };
  behind.set(provider, { integration, connections });
  return provider;
};

export const layerBridges = (integrations: ReadonlyArray<BridgeIntegration>) =>
  Layer.effect(InstalledBridges)(Effect.map(BridgeConnections, (connections) => new Map(integrations.map((integration) => [integration.id, bridgeProvider(integration, connections)]))));
