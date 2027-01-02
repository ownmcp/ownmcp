import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { type Answer, changedRecipe, composed, composedBehindFront, type Engine, field, heldOnce, listIn } from "./harness.ts";

const hello = { conversation: "c-1", text: "hello" };

const sends = (method: string, url: URL) => method === "POST" && url.pathname === "/api/conversations/c-1/messages";

const liveReads = (method: string, url: URL) => method === "GET" && url.pathname === "/api/conversations/c-1";

const said = ({ error, code, result }: Answer) => error ?? code ?? field(result, "outcome") ?? result;

const stateOf = async (call: Engine["call"], intentId: string) => {
  const answer = await call("ownmcp_attempt_show", { tool: "send_message", intentId });
  return answer.error ?? field(answer.result, "state");
};

describe("the faces of the engine over a signed-in account in its Chrome", () => {
  test("a client over stdio lists the write with its annotations and optional controls, its call sends once after one live and one token read, and without a grant it sends nothing", async () => {
    const seen = await composed({ entries: true }, async ({ stdio, sent, granted }) => {
      const client = await stdio("default");
      const { tools } = await client.listTools();
      const write = tools.find(({ name }) => name === "send_message");
      const send = (text: string) => client.callTool({ name: "send_message", arguments: { ...hello, text, account: "a" } });
      const first = await sent(() => send("hello"));
      await granted("default", "none");
      const refused = await sent(() => send("other"));
      return {
        annotations: write?.annotations,
        controls: ["intentId", "repeatOf"].map((name) => [Object.hasOwn(write?.inputSchema.properties ?? {}, name), write?.inputSchema.required?.includes(name)]),
        first: first.value.structuredContent,
        requests: first.requests,
        refused: refused.value.isError,
        more: refused.requests,
      };
    });
    expect(seen).toEqual({
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      controls: [
        [true, false],
        [true, false],
      ],
      first: { id: "c-1-m4" },
      requests: { conversation: 1, compose: 1, send: 1 },
      refused: true,
      more: {},
    });
  }, 120_000);

  test("one intent id stands for one message of one tool, also on a new connection, and a second id sends the same message again", async () => {
    const seen = await composed({}, async ({ call, sent, connected }) => {
      const first = await sent(() => call("send_message", { ...hello, intentId: "i-1" }));
      const variants = async (over: (tool: string, input: { readonly [key: string]: string }) => Promise<Answer>) => [
        said(await over("send_message", { ...hello, intentId: "i-1" })),
        said(await over("send_message", { ...hello, text: "other", intentId: "i-1" })),
        said(await over("send_transport", { ...hello, intentId: "i-1" })),
      ];
      const same = await sent(() => variants(call));
      const connection = await sent(() => connected("default", variants));
      const second = await sent(() => call("send_message", { ...hello, intentId: "i-2" }));
      return { first: [first.value.result, first.requests.send], same: [same.value, same.requests], connection: [connection.value, connection.requests], second: [second.value.result, second.requests.send] };
    });
    const again = [["committed", "InputInvalid", "InputInvalid"], {}];
    expect(seen).toEqual({ first: [{ id: "c-1-m4" }, 1], same: again, connection: again, second: [{ id: "c-1-m5" }, 1] });
  }, 120_000);

  test("an intent id of 1 or 128 characters sends over MCP and the command line and is found again, and 0 or 129 characters, both controls or text outside Unicode send nothing", async () => {
    const seen = await composed({ entries: true }, async ({ call, cli, sent }) => {
      const written = async (intentId: string) => {
        const text = `${intentId.length} characters`;
        const mcp = await sent(() => call("send_message", { ...hello, text, intentId }));
        const line = await sent(() => cli(["tool", "call", "--tool", "send_message", "--account", "a", "--input", "-", "--intent-id", intentId], { ...hello, text }));
        const shown = await cli(["attempt", "show", "--tool", "send_message", "--account", "a", "--intentId", intentId]);
        return { mcp: mcp.value.error ?? "sent", sends: [mcp.requests.send, line.requests.send], cli: line.value.exitCode, shown: [await stateOf(call, intentId), shown.exitCode, field(shown.output, "state")] };
      };
      const lengths = [];
      for (const length of [0, 1, 128, 129]) lengths.push(await written("i".repeat(length)));
      const refused = await sent(async () => [
        said(await call("send_message", { ...hello, intentId: "i-1", repeatOf: "i-2" })),
        said(await call("send_message", { ...hello, text: "\ud800" })),
        said(await call("send_message", { ...hello, "\ud800": "text" })),
      ]);
      return { lengths, refused };
    });
    const refused = { mcp: "InputInvalid", sends: [undefined, undefined], cli: 1, shown: ["InputInvalid", 1, undefined] };
    const accepted = { mcp: "sent", sends: [1, 1], cli: 0, shown: ["committed", 0, "committed"] };
    expect(seen).toEqual({ lengths: [refused, accepted, accepted, refused], refused: { value: ["InputInvalid", "InputInvalid", "InputInvalid"], requests: {}, proved: false } });
  }, 120_000);

  test("the owner and three client profiles send one message each under the same intent id, find only their own, and repeat none, and a lost reply on the command line stays unknown, also under another intent id", async () => {
    const seen = await composed({ entries: true }, async ({ stdio, cli, sent, granted, site }) => {
      const input = { ...hello, account: "a", intentId: "k-1" };
      const line = (intentId: string) => cli(["tool", "call", "--tool", "send_message", "--account", "a", "--input", "-", "--intent-id", intentId], hello);
      const owner = {
        send: async () => (await line("k-1")).output,
        receipt: async () => (await cli(["attempt", "show", "--tool", "send_message", "--account", "a", "--intentId", "k-1"])).output,
      };
      const profiles = [];
      for (const profile of ["default", "local", "local-user"]) {
        await granted(profile, "readWrite");
        const client = await stdio(profile);
        const answered = (name: string, args: { readonly [key: string]: string }) =>
          client.callTool({ name, arguments: args }).then(
            ({ structuredContent }) => structuredContent,
            (error: unknown) => String(error),
          );
        profiles.push({
          send: () => answered("send_message", input),
          receipt: () => answered("ownmcp_attempt_show", { tool: "send_message", account: "a", intentId: "k-1" }),
        });
      }
      const callers = [];
      for (const { send, receipt } of [owner, ...profiles]) {
        const requests = [(await sent(send)).requests.send, (await sent(send)).requests.send];
        const record = await receipt();
        callers.push({ requests, principal: field(record, "principal"), message: field(field(record, "value"), "id") });
      }
      await Effect.runPromise(site.reply("send", ["bare-error"]));
      const lost = await sent(() => line("k-2"));
      const after = await sent(() => line("k-2"));
      const next = await sent(() => line("k-3"));
      return { callers, lost: [lost, after, next].map(({ value, requests }) => [value.exitCode, field(field(value.output, "error"), "_tag"), requests.send]) };
    });
    const profile = (name: string) => ({ entry: "stdio", profile: name });
    expect(seen).toEqual({
      callers: [{ entry: "owner" }, profile("default"), profile("local"), profile("local-user")].map((principal, index) => ({ requests: [1, undefined], principal, message: `c-1-m${index + 4}` })),
      lost: [
        [1, "OutcomeUnknown", 1],
        [1, "OutcomeUnknown", undefined],
        [1, "AttemptOpen", undefined],
      ],
    });
  }, 120_000);

  test("a profile reduced to reads gets GrantDenied for an equal, a changed and a new write and for one that has read the conversation, and no answer names the earlier write", async () => {
    const seen = await composedBehindFront({}, async ({ call, granted, sent, site }, front) => {
      await call("send_message", { ...hello, intentId: "i-1" });
      const held = heldOnce(liveReads);
      const late = await front.during(held.rule, async () => {
        const writing = call("send_message", { ...hello, text: "held", intentId: "i-2" });
        await held.reachedBy(writing);
        await granted("default", "read");
        held.release();
        return writing;
      });
      const denied = await sent(async () => [
        await call("send_message", { ...hello, intentId: "i-1" }),
        await call("send_message", { ...hello, text: "other", intentId: "i-1" }),
        await call("send_message", { ...hello, intentId: "i-3" }),
        await call("ownmcp_attempt_show", { tool: "send_message", intentId: "i-1" }),
      ]);
      await granted("default", "readWrite");
      const applied = await Effect.runPromise(site.messages("a", "c-1"));
      return {
        applied: applied.slice(3).map(({ text }) => text),
        answers: [late, ...denied.value].map(({ error, result, attempt }) => ({ error, result, attempt })),
        requests: denied.requests,
        states: { "i-1": await stateOf(call, "i-1"), "i-2": await stateOf(call, "i-2"), "i-3": await stateOf(call, "i-3") },
      };
    });
    expect(seen).toEqual({
      applied: ["hello"],
      answers: Array.from({ length: 5 }, () => ({ error: "GrantDenied", result: undefined, attempt: undefined })),
      requests: {},
      states: { "i-1": "committed", "i-2": "not_sent", "i-3": "absent" },
    });
  }, 120_000);

  test("a read excepted from the grant leaves the list, and a call by its former name is an unknown tool with no request", async () => {
    const seen = await composed({}, async ({ call, listed, granted, sent }) => {
      const before = await listed();
      await granted("default", "readWrite", [{ account: "a", level: "readWrite", exceptions: ["read_receipt"] }]);
      const after = await listed();
      const refused = await sent(() => call("read_receipt", { id: "c-1-m1" }));
      return { gone: before.filter((name) => !after.includes(name)), refused: said(refused.value), requests: refused.requests };
    });
    expect(seen).toEqual({ gone: ["read_receipt"], refused: -32602, requests: {} });
  }, 120_000);

  test("an attempt is pending while its send is held and committed with its receipt afterwards, absent for an unused id and another profile, and locked without the journal key", async () => {
    let locked = false;
    const seen = await composedBehindFront({ stores: { unavailable: ({ purpose }) => locked && purpose === "journal" } }, async ({ call, connected, sent, restart }, front) => {
      const show = (intentId: string) => call("ownmcp_attempt_show", { tool: "send_message", intentId });
      const held = heldOnce(sends);
      const states = await front.during(held.rule, async () => {
        const writing = call("send_message", { ...hello, intentId: "i-1" });
        await held.reachedBy(writing);
        const pending = await show("i-1");
        held.release();
        const { attempt } = await writing;
        return { pending: field(pending.result, "state"), attempt };
      });
      const reads = await sent(async () => ({
        after: (await show("i-1")).result,
        unused: (await show("i-2")).result,
        other: (await connected("second", (over) => over("ownmcp_attempt_show", { tool: "send_message", intentId: "i-1" }))).result,
      }));
      locked = true;
      await restart();
      const without = await sent(async () => (await show("i-1")).error);
      return { ...states, ...reads.value, requests: [reads.requests, without.requests], without: without.value };
    });
    expect(seen).toEqual({
      pending: "pending",
      attempt: expect.any(String),
      after: expect.objectContaining({ state: "committed", receipt: seen.attempt ?? "", value: { id: "c-1-m4" } }),
      unused: { state: "absent" },
      other: { state: "absent" },
      requests: [{}, {}],
      without: "StoreLocked",
    });
  }, 120_000);

  test("after a restart on a recipe without one tool and with a write under the name of a former read, a call of the first is an unknown tool and a call of the second with its former input is refused, both with no request", async () => {
    const recipe = changedRecipe(({ post_message: retired, read_receipt: read, send_message: write, ...rest }) => ({ ...rest, send_message: write ?? null, read_receipt: write ?? null }));
    const seen = await composed({}, async ({ call, listed, restart, sent }) => {
      const before = await listed();
      await restart(["a"], { recipe });
      const after = await listed();
      const calls = await sent(async () => [await call("post_message", { thread: "c-1", body: "hello" }), await call("read_receipt", { id: "c-1-m1" })]);
      return { gone: before.filter((name) => !after.includes(name)), answers: calls.value.map(said), requests: calls.requests };
    });
    expect(seen).toEqual({ gone: ["post_message"], answers: [-32602, "InputInvalid"], requests: {} });
  }, 120_000);

  test("a call without an account names the granted accounts, a paused one included, and the text of the site is in the result alone", async () => {
    const seen = await composed({ accounts: ["a", "b", "c"], entries: true }, async ({ call, granted, paused, sent, stdio }) => {
      await granted("default", "readWrite", [{ account: "c", level: "none", exceptions: [] }]);
      const client = await stdio("default");
      const before = (await client.listTools()).tools;
      const read = await call("get_conversation", { id: "c-1" });
      await paused("b");
      const open = await sent(() => call("whoami", {}, null));
      const descriptions = ["get_conversation", "send_message"].map((name) => before.find((tool) => tool.name === name)?.description?.split("\n")[0]);
      return { descriptions, unchanged: Bun.deepEquals(before, (await client.listTools()).tools), read: read.text.includes("Message 1"), listed: JSON.stringify(before).includes("Message 1"), open: [open.value.error, open.value.text], requests: open.requests };
    });
    expect(seen).toEqual({
      descriptions: ["Reads one conversation with its messages.", "Sends a message to a conversation."],
      unchanged: true,
      read: true,
      listed: false,
      open: ["AccountRequired", expect.stringContaining("The accounts that fit are a, b.")],
      requests: {},
    });
  }, 120_000);
});
