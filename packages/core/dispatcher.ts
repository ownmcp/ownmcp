import { Effect } from "effect";
import type { Journal } from "./journal.ts";
import { type Dispatcher, makeSession as makeKernelSession, type Session, type Settings } from "./kernel.ts";
import { type Binding, type Bindings, operationOf } from "./recipe-provider.ts";
import type { ToolDefinition } from "./tool.ts";

export {
  type Acted,
  type ActionReceipt,
  asksToWait,
  type AuthorAction,
  type AuthorChain,
  type AuthorStep,
  type CaptureDisposition,
  ceilings,
  cooldownUntil,
  type Dispatched,
  type Dispatcher,
  layerDispatch,
  type Limits,
  makeAuthorChain,
  openSchedule,
  type Position,
  region,
  retryFallback,
  type Session,
  SessionBound,
  type Settings,
  settingsOf,
  SettingsUnavailable,
  type Settlement,
  type Snapshot,
  tooLarge,
  type ToolCall,
  type WhileOpen,
} from "./kernel.ts";
export { isWrite } from "./recipe-provider.ts";
export type { Allowance, Binding, Bindings, LiveWriteBinding, LiveWriteTask, PressBinding, PressedTask, ReadBinding, ReadTask, WriteBinding, WriteTask } from "./recipe-provider.ts";

type BoundTools<Tools extends ToolDefinition> = NoInfer<Bindings<Tools>> & { readonly [tool: string]: Binding | undefined };

export type DispatcherOf = <Tools extends ToolDefinition>(bindings: BoundTools<Tools>) => Dispatcher;

export const makeSession = (journal: Journal, settings: Settings, session: Session) =>
  Effect.map(
    makeKernelSession(journal, settings, session),
    (dispatcherOf): DispatcherOf =>
      (bindings) =>
        dispatcherOf((tool, input) => {
          const bound: Binding | undefined = Object.hasOwn(bindings, tool) ? bindings[tool] : undefined;
          const binding = bound !== undefined && "given" in bound && bound.given?.sets(input) === true ? bound.given.binding : bound;
          return binding === undefined ? Effect.die(new Error(`The dispatcher holds no binding for the tool ${tool}.`)) : Effect.fromResult(operationOf(binding));
        }),
  );

export const makeDispatcher = <Tools extends ToolDefinition>(journal: Journal, settings: Settings, bindings: BoundTools<Tools>, session: Session) =>
  Effect.map(makeSession(journal, settings, session), (dispatcherOf) => dispatcherOf<Tools>(bindings));
