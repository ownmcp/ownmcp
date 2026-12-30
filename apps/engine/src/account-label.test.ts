import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { AccountList } from "@ownmcp.dev/contracts/grant";
import { Effect, Result, Schema } from "effect";
import { scratch } from "../test/harness.ts";
import { actionOver, callAction, fixtureSite } from "../test/platform-engine.ts";
import { answerOf, assistantAt, closeAll, decodeAttempts, grantedIn, joinedIn, startedAt } from "../test/registered-accounts.ts";
import { freshSelector } from "./account-registry.ts";
import { mirrorLayout } from "./mirror-layout.ts";

afterEach(closeAll);

const decodeList = Schema.decodeUnknownSync(AccountList);

const startedIn = async (root: string) => {
  const engine = await startedAt(root, () => Effect.succeed(fixtureSite().executor));
  const labels = async () => Object.fromEntries(decodeList(await callAction(engine.target, "account list", {})).accounts.map(({ selector, label }) => [selector, label]));
  const rename = (account: string, label: string) => answerOf(actionOver(engine.target, "account label", { account, label }));
  return { ...engine, labels, rename };
};

describe("a new label for an account", () => {
  test("from the owner or an assistant that may change the account is in account list under the same selector, any other assistant gets GrantDenied, and activity device has one entry for each call", async () => {
    const root = scratch("label-rights");
    const [writes = "", reads = "", hidden = ""] = await joinedIn(root, 3);
    grantedIn(root, { [writes]: "readWrite", [reads]: "read" });
    const { target, labels, rename } = await startedIn(root);
    const { outcome } = await assistantAt(target);
    const before = await labels();
    const byOwner = await rename(writes, "  Ann at work ");
    const afterOwner = await labels();
    const absent = freshSelector();
    const byAssistant = [];
    for (const account of [writes, reads, hidden, absent]) byAssistant.push(await outcome("ownmcp_account_label", { account, label: "Ann at home" }));
    const afterAssistant = await labels();
    const { attempts } = decodeAttempts(await callAction(target, "activity device", {}));
    expect({ byOwner, afterOwner, byAssistant, afterAssistant }).toEqual({
      byOwner: { account: writes, state: "active", label: "Ann at work" },
      afterOwner: { ...before, [writes]: "Ann at work" },
      byAssistant: [{ account: writes, state: "active", label: "Ann at home" }, "GrantDenied", "GrantDenied", "GrantDenied"],
      afterAssistant: { ...before, [writes]: "Ann at home" },
    });
    expect(attempts.flatMap(({ by, action, target: on, outcome: end }) => (action === "account label" ? [[by.kind, on, end]] : [])).toReversed()).toEqual([
      ["owner", writes, { kind: "returned", state: "active" }],
      ["assistant", writes, { kind: "returned", state: "active" }],
      ["assistant", reads, { kind: "failed", error: "GrantDenied" }],
      ["assistant", hidden, { kind: "failed", error: "GrantDenied" }],
      ["assistant", absent, { kind: "failed", error: "GrantDenied" }],
    ]);
  });

  test("is no tool of an assistant without desktop control, and the label stays", async () => {
    const root = scratch("label-switch");
    const [account = ""] = await joinedIn(root, 1);
    grantedIn(root, { [account]: "readWrite" });
    const { target, labels } = await startedIn(root);
    const before = await labels();
    await callAction(target, "client group", { id: "default", desktopControl: false });
    const { listed, outcome } = await assistantAt(target);
    expect({ listed: (await listed()).includes("ownmcp_account_label"), answer: await outcome("ownmcp_account_label", { account, label: "Ann" }), after: await labels() }).toEqual({ listed: false, answer: -32602, after: before });
  });

  test("goes to a disconnected account and stays after a restart, and an account that is being deleted refuses it", async () => {
    const root = scratch("label-disconnected");
    const [kept = "", going = ""] = await joinedIn(root, 2);
    const first = await startedIn(root);
    for (const account of [kept, going]) await callAction(first.target, "account disconnect", { account });
    const renamed = await first.rename(kept, "Ann");
    const stuck = `${mirrorLayout(root).fileOf(going, "g1")}-journal`;
    mkdirSync(path.join(stuck, "inner"), { recursive: true });
    const deletion = await callAction(first.target, "account delete-data", { account: going, classes: ["mirror"] });
    const before = await first.labels();
    const refused = Result.match(await actionOver(first.target, "account label", { account: going, label: "Bob" }), { onFailure: (error) => error, onSuccess: () => "renamed" });
    const after = await first.labels();
    await first.stop();
    const again = await startedIn(root);
    const restarted = await again.labels();
    rmSync(stuck, { recursive: true });
    expect({ renamed, deletion, refused, named: before[kept], after, restarted: restarted[kept] }).toEqual({
      renamed: { account: kept, state: "disconnected", label: "Ann" },
      deletion: expect.objectContaining({ state: "deleting" }),
      refused: expect.objectContaining({ _tag: "InputInvalid", details: [{ origin: "core", text: "This account is being deleted. A new sign-in adds a new account." }], paths: ["/account"] }),
      named: "Ann",
      after: before,
      restarted: "Ann",
    });
  });

  test("has 1 to 60 characters, and an empty or longer one changes nothing", async () => {
    const root = scratch("label-length");
    const [account = ""] = await joinedIn(root, 1);
    grantedIn(root, { [account]: "readWrite" });
    const { target, labels, rename } = await startedIn(root);
    const { outcome } = await assistantAt(target);
    const longest = "a".repeat(60);
    const accepted = await rename(account, longest);
    const refused = [];
    for (const label of ["", "   ", "a".repeat(61)]) refused.push(await outcome("ownmcp_account_label", { account, label }));
    expect({ accepted, refused, after: await labels() }).toEqual({
      accepted: { account, state: "active", label: longest },
      refused: ["InputInvalid", "InputInvalid", "InputInvalid"],
      after: { [account]: longest },
    });
  });
});
