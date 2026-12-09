import type { Layer } from "effect";
import type { layerActions } from "./actions.ts";
import type { Accounts, PlatformTools, WriteJournal } from "./admission.ts";

type Holds<T extends true> = T;
type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Requirement<T> = T extends Layer.Layer<infer _Out, infer _Error, infer R> ? R : never;
type Runnable<R> = [R] extends [never] ? true : false;
type LeftAfter<Provided> = Exclude<Requirement<typeof layerActions>, Provided>;

export type TheActionsNeedTheThreeServices = Holds<Equals<Requirement<typeof layerActions>, Accounts | PlatformTools | WriteJournal>>;
export type WithoutAccountsTheActionsDoNotRun = Holds<Equals<LeftAfter<PlatformTools | WriteJournal>, Accounts>>;
export type WithoutPlatformToolsTheActionsDoNotRun = Holds<Equals<LeftAfter<Accounts | WriteJournal>, PlatformTools>>;
export type WithoutWriteJournalTheActionsDoNotRun = Holds<Equals<LeftAfter<Accounts | PlatformTools>, WriteJournal>>;
export type WithAllThreeTheActionsRun = Holds<Runnable<LeftAfter<Accounts | PlatformTools | WriteJournal>>>;
