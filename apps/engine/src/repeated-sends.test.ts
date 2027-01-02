import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { profileOf, scopeOf } from "@ownmcp.dev/core/grant";
import { journalMigrations } from "@ownmcp.dev/core/journal";
import { Carrier } from "@ownmcp.dev/mirror/carrier";
import { open } from "@ownmcp.dev/mirror/store";
import { Effect, Result } from "effect";
import { Reactivity } from "effect/reactivity";
import { connectedAs, connectEngineAt, scriptedBrowser } from "../test/connect-engine.ts";
import { scratch } from "../test/harness.ts";
import { keyFile, nativeCarrier } from "../test/mirror-start.ts";
import { callAction, json } from "../test/platform-engine.ts";
import { assistantAt, closeAll } from "../test/registered-accounts.ts";
import { journalFile } from "./platform.ts";

const stopping: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  await closeAll();
  for (const stop of stopping.splice(0).reverse()) await stop();
});

const message = { conversation: "c-77", text: "Lunch-at-noon", intentId: "say-it-once" };

const granted = (profile: string) => ({ principal: { entry: "stdio", profile }, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] });

const sealsIn = (root: string) => {
  const key = new Uint8Array(fs.readFileSync(keyFile(root, { purpose: "journal", account: "dispatch", generation: "0" })));
  const read = Effect.flatMap(open({ path: journalFile(root), key, identity: "dispatch", generation: "retained", migrations: journalMigrations }), (sql) => sql<{ readonly seal: string }>`SELECT seal FROM deleted_intent`);
  return Effect.runPromise(Effect.scoped(read).pipe(Effect.provideService(Carrier, nativeCarrier), Effect.provide(Reactivity.layer)));
};

const isRefused = (answer: unknown) => answer === "GrantDenied";

const world = (label: string, firstStatus: number) => {
  const root = scratch(`repeated-sends-${label}`);
  const people: Array<string> = [];
  const browser = scriptedBrowser(root, (request) => {
    if (request.operation !== "sendMessage") return undefined;
    people.push(request.account);
    return people.length === 1 && firstStatus !== 201 ? json(firstStatus, { error: "gone" }) : undefined;
  });
  fs.writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: true }, { id: "other", desktopControl: true }], grants: [granted("default"), granted("other")] }));
  const started = async () => {
    const engine = await connectEngineAt(root, browser);
    stopping.push(engine.stop);
    return engine;
  };
  return { root, people, browser, started };
};

test.each(
  ([["arrived", 201], ["may have arrived", 500]] as const).flatMap(([outcome, status]) =>
    ([["another person who was connected before the deletion", "ben", "before"], ["another person who is connected after it", "ben", "after"], ["the same person who is connected again", "ann", "after"]] as const).map((row) => [outcome, ...row, status] as const),
  ),
)("a message that %s is not sent again from %s by the same call without an account, and under a new intent only if no unclear one stands before it", async (_, _from, name, time, status) => {
  const { people, browser, started } = world(`${status}-${name}-${time}`, status);
  const engine = await started();
  const { outcome } = await assistantAt(engine.target);
  const ann = await connectedAs(engine, browser, "ann");
  await outcome("send_message", message);
  await callAction(engine.target, "account disconnect", { account: ann });
  if (time === "before") await connectedAs(engine, browser, name);
  await callAction(engine.target, "account delete-data", { account: ann, classes: ["mirror", "browser"] });
  if (time === "after") await connectedAs(engine, browser, name);
  const again = await outcome("send_message", message);
  const next = await outcome("send_message", { ...message, intentId: "say-another" });
  const isAsked = status === 500 && time === "after";
  expect({ again: isRefused(again) || again, next: typeof next === "string" ? next : "sent", people }).toEqual({ again: true, next: isAsked ? "AttemptOpen" : "sent", people: isAsked ? ["ann"] : ["ann", name] });
});

test("after a restart the same call still sends nothing, another assistant with the same intent sends, and what stays names neither", async () => {
  const { root, people, browser, started } = world("restarted", 201);
  const first = await started();
  const ann = await connectedAs(first, browser, "ann");
  await (await assistantAt(first.target)).outcome("send_message", message);
  await callAction(first.target, "account disconnect", { account: ann });
  await callAction(first.target, "account delete-data", { account: ann, classes: ["mirror", "browser"] });
  await closeAll();
  await first.stop();
  const seals = (await sealsIn(root)).map(({ seal }) => seal);
  const second = await started();
  await connectedAs(second, browser, "ben");
  const again = await (await assistantAt(second.target)).outcome("send_message", message);
  const kept = [...people];
  const other = await (await assistantAt(second.target, "other")).outcome("send_message", message);
  expect({ again, kept, other: typeof other, people }).toEqual({ again: "GrantDenied", kept: ["ann"], other: "object", people: ["ann", "ben"] });
  expect(seals).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/u)]);
  expect(seals).not.toContain(new Bun.CryptoHasher("sha256").update(JSON.stringify({ intent: message.intentId, scope: scopeOf(Result.getOrThrow(profileOf("default"))) })).digest("hex"));
});
