import { describe, expect, test } from "bun:test";
import { accountLink } from "@ownmcp.dev/contracts/errors";
import { Option } from "effect";
import { AppRoute, inputsOf, linkPath, noListedTools, type ToolLink } from "./routes.ts";

const parsed = (location: string) => Option.getOrUndefined(AppRoute.parse(location));

describe("the route map", () => {
  test("opens Integrations at the root and the catch-all at a path that names no destination", () => {
    expect(parsed("/")?._tag).toBe("Accounts");
    for (const location of ["/nowhere", "/integration/", "/tool/only-one", "/tool/a/%E0%A4%A", "/integration/%GG"]) expect(parsed(location)?._tag).toBe("NotFound");
  });

  test("derives each destination and its parameters from the location", () => {
    expect(parsed("/activity")?._tag).toBe("Activity");
    expect(parsed("/activity/alex")).toMatchObject({ _tag: "AccountActivity", params: { account: "alex" } });
    expect(parsed("/accounts")?._tag).toBe("Accounts");
    expect(parsed("/accounts/a%2Fb")).toEqual(AppRoute.Account({ params: { selector: "a/b" } }));
    expect(parsed("/assistants")?._tag).toBe("Assistants");
    expect(parsed("/assistants/abcdefghijklmnopqrstuv")).toEqual(AppRoute.Registration({ params: { registration: "abcdefghijklmnopqrstuv" } }));
    expect(parsed("/assistants/abcdefghijklmnopqrstuv/linkedin?account=alex-morgan")).toEqual(AppRoute.RegistrationIntegration({ params: { registration: "abcdefghijklmnopqrstuv", integration: "linkedin" } }));
    expect(parsed("/assistant/default")).toEqual(AppRoute.Assistant({ params: { id: "default" } }));
    expect(parsed("/assistant/default/linkedin?account=alex-morgan")).toEqual(AppRoute.AssistantIntegration({ params: { id: "default", integration: "linkedin" } }));
    expect(parsed("/integration/mail%20box")).toEqual(AppRoute.Integration({ params: { id: "mail box" } }));
    expect(parsed("/tool/mail/send%20draft?to=a%40b.example&subject=Hi%20there")).toEqual(AppRoute.Tool({ params: { integration: "mail", name: "send draft" } }));
    expect(inputsOf("/tool/mail/send%20draft?to=a%40b.example&subject=Hi%20there")).toEqual([
      ["to", "a@b.example"],
      ["subject", "Hi there"],
    ]);
  });

  test("writes a path that reads back as the same destination", () => {
    const tool = AppRoute.Tool({ params: { integration: "a/b", name: "c?d" } });
    expect(parsed(AppRoute.print(tool))).toEqual(tool);
  });

  test("reads no inputs from a query it cannot decode exactly", () => {
    for (const location of ["/tool/mail/send?to=%GG", "/tool/mail/send?to=%FF", "/tool/mail/send?%E0%A4%A=1", "/tool/mail/send?=1"]) expect(inputsOf(location)).toBeUndefined();
  });
});

describe("an ownmcp link", () => {
  test("opens a section, an integration, and a tool of the device catalog with its query as written", () => {
    const installed = ({ integration, name }: ToolLink) => integration === "mail" && name === "send";
    expect(linkPath("ownmcp://settings", noListedTools)).toBe("/settings");
    expect(linkPath("ownmcp://settings/", noListedTools)).toBe("/settings");
    expect(linkPath("ownmcp://settings/storage", noListedTools)).toBe("/settings/storage");
    expect(linkPath("ownmcp://settings/private-network", noListedTools)).toBe("/settings/private-network");
    expect(linkPath("ownmcp://settings/connection-details", noListedTools)).toBe("/settings/connection-details");
    expect(linkPath("ownmcp://settings/storage?x=1", noListedTools)).toBeUndefined();
    expect(linkPath("ownmcp://integration/mail", noListedTools)).toBe("/integration/mail");
    expect(linkPath("ownmcp://tool/mail/send?to=a%40b.example&body=hello", installed)).toBe("/tool/mail/send?to=a%40b.example&body=hello");
    expect(linkPath("ownmcp://tool/mail/delete?id=1", installed)).toBeUndefined();
  });

  test.each(["0f8fad5b-d9cb-469f-a165-70867728950e", "a/b c", "50%", "é?#&"])("that names the account %s to an assistant opens the page of that account", (selector) => {
    expect(linkPath(accountLink(selector), noListedTools)).toBe(AppRoute.Account.href({ params: { selector } }));
  });

  test("opens the tray's places", () => {
    expect(linkPath({ place: "default" }, noListedTools)).toBe("/");
    expect(linkPath({ place: "settings" }, noListedTools)).toBe("/settings");
  });

  test("opens no tool while the device catalog holds none", () => {
    expect(linkPath("ownmcp://tool/mail/send?to=a%40b.example", noListedTools)).toBeUndefined();
  });

  test("opens nothing for a link it cannot read exactly as written or a destination that takes no query", () => {
    const installed = () => true;
    for (const link of [
      "ownmcp://integration/%GG/../github",
      "ownmcp://integration/%GG\\..\\github",
      "ownmcp://integration/%FF\\..\\github",
      "ownmcp://integration/x/./../github",
      "ownmcp://integration/github#%GG",
      "ownmcp://integration/git hub",
      "ownmcp://integration/github?x=%GG",
      "ownmcp://integration/github?x=%FF",
      "ownmcp://integration/github?x=1",
      "ownmcp://tool/mail/send?to=%GG",
      "ownmcp://tool/mail/send?to=%FF",
      "ownmcp://tool/mail/send?%E0%A4%A=1",
      "ownmcp://tool/mail/send?=1",
      "ownmcp://settings//",
      "ownmcp://settings/storage/",
      "ownmcp://settings/?x=1",
    ])
      expect(linkPath(link, installed)).toBeUndefined();
  });

  test("keeps repeated fields, a plus as a space and an escaped plus", () => {
    expect(linkPath("ownmcp://tool/mail/send?tag=a&tag=b+c&sum=1%2B1", () => true)).toBe("/tool/mail/send?tag=a&tag=b+c&sum=1%2B1");
    expect(inputsOf("/tool/mail/send?tag=a&tag=b+c&sum=1%2B1")).toEqual([
      ["tag", "a"],
      ["tag", "b c"],
      ["sum", "1+1"],
    ]);
  });

  test("opens nothing for another scheme or an unknown destination", () => {
    for (const link of ["https://tool/mail/send", "ownmcp://call/mail/send", "ownmcp://tool/mail", "ownmcp:///", "ownmcp:///example/integration/mail", "ownmcp:////example/integration/mail", "not a link"]) expect(linkPath(link, () => true)).toBeUndefined();
  });
});
