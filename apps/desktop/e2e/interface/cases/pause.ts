import { type Engine, expect, test } from "../fixture.ts";

test.use({ accounts: { Ada: "active", Ben: "active" } });

const refusedAs = (kind: string) => ({ isError: true, _meta: { "ownmcp/error": { class: kind } } });

const allowOnly = async ({ ask }: Engine, allowed: string, removed: string) => {
  const { grant, revision } = await ask("client access", { principal: { entry: "stdio", profile: "default" } });
  await ask("client grant", {
    grant: { ...grant, selection: { kind: "namedAccounts" }, entries: [{ kind: "account", account: allowed, integration: "site", level: "readWrite", exceptions: [] }] },
    expectedRevision: revision,
    edit: { accepted: [], removed: [{ kind: "account", account: removed, integration: "site" }] },
  });
};

const statesIn = async ({ ask }: Engine) => Object.fromEntries((await ask("account list", {})).accounts.map(({ label, state }) => [label, state]));

test("the switch pauses and resumes an account for the engine and for an assistant", async ({ page, engine, assistant }) => {
  const [ada, ben] = [await engine.selectorOf("Ada"), await engine.selectorOf("Ben")];
  await allowOnly(engine, ada, ben);
  const read = (account: string) => assistant.call("get_conversation", { account, id: "c-1", fresh: true });
  const tools = await assistant.tools();
  const absent = await read("nobody000000");
  expect(await read(ada)).toMatchObject({ structuredContent: { id: "c-1" } });
  expect(absent).toMatchObject(refusedAs("GrantDenied"));
  expect(await read(ben)).toEqual(absent);

  await page.goto(`/accounts/${ada}`);
  const use = page.getByRole("switch", { name: "Assistants and apps can use this account" });
  await use.click();
  await expect(use).not.toBeChecked();
  expect(await statesIn(engine)).toEqual({ Ada: "paused", Ben: "active" });
  expect(await read(ada)).toMatchObject(refusedAs("AccountPaused"));
  expect(await assistant.tools()).toEqual(tools);

  await engine.ask("account pause", { account: ben });
  expect(await read(ben)).toEqual(absent);

  await use.click();
  await expect(use).toBeChecked();
  expect(await statesIn(engine)).toEqual({ Ada: "active", Ben: "paused" });
  expect(await read(ada)).toMatchObject({ structuredContent: { id: "c-1" } });
  expect(await assistant.tools()).toEqual(tools);
});
