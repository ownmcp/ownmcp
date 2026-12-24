import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { type Entry, type Grant, GrantAccess, type GrantEdit, type Level } from "@ownmcp/contracts/grant";
import { Effect, Result, Schema } from "effect";
import { noEdit } from "../test/grants.ts";
import { scratch } from "../test/harness.ts";
import { actionOver, callAction, fixtureRecipes, fixtureSite, integration, openIntegration, seedAccounts } from "../test/platform-engine.ts";
import { assistantAt, closeAll, inRegistry, lostIntegration, startedAt } from "../test/registered-accounts.ts";
import { freshSelector } from "./account-registry.ts";
import { stdio } from "./profiles.ts";

afterEach(closeAll);

const decodeAccess = Schema.decodeUnknownSync(GrantAccess);

const newTool = "list_stations";

const every: Grant["selection"] = { kind: "allAccounts", defaultLevel: "readWrite" };

const offFor = async (label: string, events: ReadonlyArray<"Disconnect" | "Forget">, { level = "readWrite", selection = { kind: "namedAccounts" } }: { readonly level?: Level; readonly selection?: Grant["selection"] } = {}) => {
  const root = scratch(`new-tools-${label}`);
  const [kept, other] = [freshSelector(), freshSelector()];
  await inRegistry(root, (registry) =>
    Effect.gen(function* () {
      yield* registry.enrol(kept, integration, "several");
      yield* registry.enrol(other, openIntegration, "several");
      for (const _tag of events) yield* registry.apply(other, { _tag });
    }),
  );
  await seedAccounts(root, [kept, other]);
  const entryOf = (account: string, site: string, held: Level): Entry => ({ kind: "account", account, integration: site, level: held, exceptions: [] });
  const entries = selection.kind === "allAccounts" ? [] : [entryOf(kept, integration, "readWrite"), entryOf(other, openIntegration, level)];
  const off: Grant = { principal: stdio("default"), selection, newTools: "off", known: ["whoami"], entries };
  fs.writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: true }], grants: [off] }));
  const started = async (missing?: string) => {
    const { target, stop } = await startedAt(root, () => Effect.succeed(fixtureSite().executor), undefined, new Map([...fixtureRecipes].filter(([named]) => named !== missing)));
    const access = async () => decodeAccess(await callAction(target, "client access", { principal: stdio("default") }));
    const save = async (newTools: Grant["newTools"], edit: GrantEdit = noEdit) => {
      const { grant, revision } = await access();
      const answer = await actionOver(target, "client grant", { grant: { ...grant, newTools }, expectedRevision: revision, edit });
      return Result.isSuccess(answer) ? decodeAccess(answer.success).grant.newTools : answer.failure;
    };
    const opens = async () => (await (await assistantAt(target)).listed()).includes(newTool);
    return { target, stop, access, save, opens };
  };
  return { root, other, started };
};

const connectedAgain = (root: string, account: string) => inRegistry(root, (registry) => registry.connect(account, 2, "several"));

const refused = expect.objectContaining({ _tag: "InputInvalid", paths: ["/grant/newTools"] });

describe("turning new tools on for an assistant", () => {
  test.each([
    ["active", []],
    ["disconnected", ["Disconnect"]],
  ] as const)("is refused and changes nothing while the integration of an %s account is not installed, and opens the new tool once it is back", async (state, events) => {
    const { root, other, started } = await offFor(state, events);
    const without = await started(openIntegration);
    const unchanged = await without.save("off");
    const before = await without.access();
    const answer = await without.save("level");
    const after = await without.access();
    await without.stop();
    if (state === "disconnected") await connectedAgain(root, other);
    const back = await started();
    const closed = await back.opens();
    const accepted = await back.save("level");
    expect({ unchanged, answer, same: after, closed, accepted, opened: await back.opens() }).toEqual({ unchanged: "off", answer: refused, same: before, closed: false, accepted: "level", opened: true });
  });

  test("names every integration that is not installed", async () => {
    const { root, started } = await offFor("names", [], { selection: every });
    const lost = freshSelector();
    await inRegistry(root, (registry) => Effect.andThen(registry.enrol(lost, lostIntegration, "several"), registry.apply(lost, { _tag: "Disconnect" })));
    const text = JSON.stringify(await (await started(openIntegration)).save("level"));
    expect([openIntegration, lostIntegration, integration].map((name) => new RegExp(`[ ,]${name}[,.]`, "u").test(text))).toEqual([true, true, false]);
  });

  test("goes through when the same Save takes the account out", async () => {
    const { other, started } = await offFor("removed", ["Disconnect"]);
    const without = await started(openIntegration);
    const saved = await without.save("level", { accepted: [], removed: [{ kind: "account", account: other, integration: openIntegration }] });
    expect({ saved, entries: (await without.access()).grant.entries.some((entry) => entry.integration === openIntegration) }).toEqual({ saved: "level", entries: false });
  });

  test("goes through once the data of the account is deleted, and while its deletion waits", async () => {
    const deleted = await offFor("deleted", [], { selection: every });
    const first = await deleted.started(openIntegration);
    const connected = await first.save("level");
    await callAction(first.target, "account disconnect", { account: deleted.other });
    const disconnected = await first.save("level");
    const deletion = await callAction(first.target, "account delete-data", { account: deleted.other, classes: ["mirror", "browser"] });
    const erased = await first.save("level");
    const deleting = await (await (await offFor("deleting", ["Disconnect", "Forget"], { selection: every })).started(openIntegration)).save("level");
    expect({ connected, disconnected, deletion, erased, deleting }).toEqual({ connected: refused, disconnected: refused, deletion: expect.objectContaining({ state: "erased" }), erased: "level", deleting: "level" });
  });

  test("goes through for an account without access, which has none after its integration is back and it is connected again", async () => {
    const { root, other, started } = await offFor("none", ["Disconnect"], { level: "none" });
    const without = await started(openIntegration);
    const saved = await without.save("level");
    await without.stop();
    await connectedAgain(root, other);
    const assistant = await assistantAt((await started()).target);
    expect({ saved, called: await assistant.outcome(newTool, { account: other }) }).toEqual({ saved: "level", called: "GrantDenied" });
  });
});
