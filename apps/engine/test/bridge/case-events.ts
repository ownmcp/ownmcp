import path from "node:path";
import { BridgeEvent } from "@ownmcp.dev/bridge-sdk/connect";
import { Page } from "@ownmcp.dev/bridge-sdk/history";
import { Schema } from "effect";
import type { CaseStep } from "../../../../fixtures/chat/case.ts";

export interface CaseAccount {
  readonly platform: string;
  readonly id: string;
}

const conformance = path.resolve(import.meta.dir, "../../../../fixtures/conformance");

const named = (id: string, minute: string) => ({ id, at: `2026-12-01T10:${minute}:00.000Z` });

const invented = { self: "person-1", person: "person-2", other: "person-3", chat: "chat-1", one: named("message-1", "00"), two: named("message-2", "05"), three: named("message-3", "10"), mine: named("message-4", "15"), later: named("message-5", "20") };

const decodeEvent = Schema.decodeUnknownSync(BridgeEvent, { onExcessProperty: "error" });

const decodePage = Schema.decodeUnknownSync(Page, { onExcessProperty: "error" });

const isObject = (value: Schema.Json | undefined): value is Schema.JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

const sampled = (value: string) => {
  if (!value.startsWith("$")) return value;
  const found = value.slice(1).split(".").reduce<Schema.Json | undefined>((held, key) => (isObject(held) ? held[key] : undefined), invented);
  const text = isObject(found) ? found["id"] : found;
  if (typeof text !== "string") throw new Error(`the sample has no ${value}`);
  return text;
};

const filled = (value: Schema.Json, account: CaseAccount): Schema.Json => {
  if (typeof value === "string") return sampled(value);
  if (Array.isArray(value)) return value.map((held) => filled(held, account));
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, held]) => {
      if (key === "row") return [[key, held]];
      if (key === "coverage" && typeof held === "boolean") return [];
      return [[key, key === "thread" && typeof held === "string" ? { platform: account.platform, account: account.id, id: sampled(held) } : filled(held, account)]];
    }),
  );
};

const eventOf = (step: CaseStep, account: CaseAccount, place: number) => {
  if ("event" in step) return decodeEvent(filled(step.event, account));
  if ("change" in step) {
    const { source, request, repeatable } = step;
    const checkpoint = { scope: "events", epoch: "first", after: place === 0 ? null : `${place}`, value: `${place + 1}` };
    return decodeEvent({ _tag: "Batch", source, changes: [filled(step.change, account)], ...(request === undefined ? {} : { request }), ...(repeatable === true ? { checkpoint } : {}) });
  }
  if (!("answer" in step) || !isObject(step.answer) || step.answer["_tag"] !== "Page") return undefined;
  const page = filled(step.answer, account);
  return isObject(page) ? decodePage({ more: "unknown", ...page, ...(page["reached"] === true ? { reached: "reached" } : {}) }) : undefined;
};

export const eventsOf = ({ steps }: { readonly steps: ReadonlyArray<CaseStep> }, account: CaseAccount): ReadonlyArray<BridgeEvent | Page> => {
  let place = 0;
  return steps.flatMap((step) => {
    const event = eventOf(step, account, place);
    if ("change" in step && step.repeatable === true) place += 1;
    return event === undefined ? [] : [event];
  });
};

export const readCases = async (file: string): Promise<ReadonlyArray<{ readonly id: string; readonly steps: ReadonlyArray<CaseStep> }>> => (await Bun.file(path.join(conformance, file)).json()).cases;

export const caseFiles = ["every-platform.json", ...new Bun.Glob("*/cases.json").scanSync(conformance)].toSorted();

export const caseNamed = async (file: string, id: string, account: CaseAccount) => {
  const found = (await readCases(file)).find((held) => held.id === id);
  if (found === undefined) throw new Error(`${file} has no case ${id}`);
  return eventsOf(found, account);
};
