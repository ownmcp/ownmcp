import { afterEach, describe, expect, test } from "bun:test";
import { GrantAccess } from "@ownmcp.dev/contracts/grant";
import { Schema } from "effect";
import { grantOver } from "../platform-engine.ts";
import { until } from "../registered-accounts.ts";
import { withStoredEvents } from "../stored-event.ts";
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

const unread = async () => {
  const engine = await servedAt({ toolbox: withStoredEvents });
  const { listener } = await engine.switchOn();
  const { id, access } = await engine.signedIn();
  const length = 32 * 1024 * 1024;
  const client = await raw(listener, "tools/call", { name: "stored_event", arguments: { account: "a", length } }, { token: access, headers: { "tailscale-user-login": owner.login } });
  await client.status();
  client.socket.pause();
  return { engine, id, client, length };
};

describe("a stored answer whose client does not read", () => {
  test.each([
    ["the registration is removed", async (engine: Awaited<ReturnType<typeof servedAt>>, id: string) => expect(await engine.action("client remove", { registration: id })).not.toHaveProperty("unconfirmed")],
    ["the owner of the private network changes", async (engine: Awaited<ReturnType<typeof servedAt>>) => void (await engine.rebind(otherOwner))],
    ["the account is paused", async (engine: Awaited<ReturnType<typeof servedAt>>) => expect(await engine.action("account pause", { account: "a" })).toEqual({ account: "a", state: "paused" })],
  ])("is cut when %s", async (_, change) => {
    const { engine, id, client, length } = await unread();
    await change(engine, id);
    client.socket.resume();
    await client.until(({ closed }) => closed);
    expect({ status: await client.status(), whole: client.state.text.length > length }).toEqual({ status: 200, whole: false });
  }, 60_000);

  test("lets the owner see the saved grant and its new revision while the change still waits", async () => {
    const { engine, id } = await unread();
    const { principal } = levelled(id, "none");
    const revision = async () => Schema.decodeUnknownSync(GrantAccess)(await engine.action("client access", { principal })).revision;
    const before = await revision();
    const order: string[] = [];
    const granting = grantOver(engine.target, levelled(id, "none"), ["a"]).then(() => order.push("answered"));
    await until(async () => (await revision()) !== before);
    order.push("shown");
    await granting;
    expect(order).toEqual(["shown", "answered"]);
  }, 60_000);
});
