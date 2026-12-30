import { afterEach, describe, expect, test } from "bun:test";
import { GrantAccess } from "@ownmcp.dev/contracts/grant";
import { Schema } from "effect";
import { scratch } from "../harness.ts";
import { grantOver } from "../platform-engine.ts";
import { joinedIn, until } from "../registered-accounts.ts";
import { withStoredEvents } from "../stored-event.ts";
import { countingDirectWrites } from "./direct-writes.ts";
import { closeRoutes, raw } from "./harness.ts";
import { levelled, otherOwner, servedAt } from "./served.ts";
import { owner } from "./sign-in.ts";

afterEach(closeRoutes);

describe("an open listen", () => {
  test("hears nothing more once the hour of its access token has passed", async () => {
    const engine = await servedAt();
    await engine.switchOn();
    const { id, access } = await engine.signedIn();
    const listening = await engine.listening(access);
    await engine.time.later(3_600_001);
    await grantOver(engine.target, levelled(id, "read"), ["a"]);
    await grantOver(engine.target, levelled(id, "none"), ["a"]);
    await listening.until(({ closed }) => closed);
    expect({ changes: listening.changes(), orderly: listening.state.text.endsWith("0\r\n\r\n") }).toEqual({ changes: 0, orderly: false });
  });

  test("hears nothing more once its access token alone is revoked, while a listen of the next token of the same sign-in goes on", async () => {
    const engine = await servedAt();
    await engine.switchOn();
    const { id, access, refresh } = await engine.signedIn();
    const first = await engine.listening(access);
    const second = await engine.listening((await engine.refresh(id, refresh)).body.access_token);
    const revoked = (await engine.revoke(id, access)).status;
    await grantOver(engine.target, levelled(id, "read"), ["a"]);
    await grantOver(engine.target, levelled(id, "none"), ["a"]);
    await second.heard(1);
    await first.until(({ closed }) => closed);
    expect({ revoked, first: first.changes(), second: second.isEnded() }).toEqual({ revoked: 200, first: 0, second: false });
  });
});

const unread = async (token: "first" | "next" = "first") => {
  const root = scratch("unread");
  const [account = ""] = await joinedIn(root, 1);
  const engine = await servedAt({ root, accounts: [account], toolbox: withStoredEvents });
  const { listener } = await engine.switchOn();
  const { id, access, refresh } = await engine.signedIn();
  const next = token === "next" ? (await engine.refresh(id, refresh)).body.access_token : undefined;
  const length = 32 * 1024 * 1024;
  const client = await raw(listener, "tools/call", { name: "stored_event", arguments: { account, length } }, { token: next ?? access, headers: { "tailscale-user-login": owner.login } });
  await client.status();
  client.socket.pause();
  return { engine, id, access, refresh, account, client, length };
};

type Unread = Awaited<ReturnType<typeof unread>>;

describe("a stored answer whose client does not read", () => {
  test.each([
    ["the registration is removed", async ({ engine, id }: Unread) => expect(await engine.action("client remove", { registration: id })).not.toHaveProperty("unconfirmed")],
    ["the owner of the private network changes", async ({ engine }: Unread) => void (await engine.rebind(otherOwner))],
    ["the account is paused", async ({ engine, account }: Unread) => expect(await engine.action("account pause", { account })).toEqual({ account, state: "paused" })],
    ["it loses its right to the account", async ({ engine, id, account }: Unread) => expect(await grantOver(engine.target, levelled(id, "none"), [account])).not.toHaveProperty("unconfirmed")],
    ["its access token is revoked", async ({ engine, id, access }: Unread) => expect((await engine.revoke(id, access)).status).toBe(200)],
    ["its refresh token is revoked, which ends the whole sign-in", async ({ engine, id, refresh }: Unread) => expect((await engine.revoke(id, refresh)).status).toBe(200)],
  ])("is cut when %s", async (_, change) => {
    const asked = await unread();
    const { client, length } = asked;
    await change(asked);
    client.socket.resume();
    await client.until(({ closed }) => closed);
    expect({ status: await client.status(), whole: client.state.text.length > length }).toEqual({ status: 200, whole: false });
  }, 60_000);

  test.each([
    ["its access token", ({ access }: Unread) => access],
    ["its refresh token", ({ refresh }: Unread) => refresh],
  ])("leaves with no further byte once the revocation of %s has answered", async (_, tokenOf) => {
    const { waits, mark, restore } = countingDirectWrites();
    try {
      const asked = await unread();
      await until(async () => waits());
      const status = (await asked.engine.revoke(asked.id, tokenOf(asked))).status;
      const leftSince = mark();
      asked.client.socket.resume();
      await asked.client.until(({ closed }) => closed);
      expect({ status, left: leftSince() }).toEqual({ status: 200, left: 0 });
    } finally {
      restore();
    }
  }, 60_000);

  test("goes on when the older access token of the same sign-in is revoked", async () => {
    const { engine, id, access, client, length } = await unread("next");
    const revoked = (await engine.revoke(id, access)).status;
    client.socket.resume();
    await client.until(({ closed, text }) => closed || text.length > length);
    expect({ revoked, whole: client.state.text.length > length }).toEqual({ revoked: 200, whole: true });
  }, 60_000);

  test("lets the owner see the saved grant and its new revision while the change still waits", async () => {
    const { engine, id, account } = await unread();
    const { principal } = levelled(id, "none");
    const revision = async () => Schema.decodeUnknownSync(GrantAccess)(await engine.action("client access", { principal })).revision;
    const before = await revision();
    const order: string[] = [];
    const granting = grantOver(engine.target, levelled(id, "none"), [account]).then(() => order.push("answered"));
    await until(async () => (await revision()) !== before);
    order.push("shown");
    await granting;
    expect(order).toEqual(["shown", "answered"]);
  }, 60_000);
});
