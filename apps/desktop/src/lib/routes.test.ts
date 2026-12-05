import { describe, expect, test } from "bun:test";
import { destinationOf, linkPath, noInstalledTools, pathOf } from "./routes.ts";

describe("the route map", () => {
  test("opens Activity at the root and at a path that names no destination", () => {
    for (const location of ["/", "/nowhere", "/integration/", "/tool/only-one", "/tool/a/%E0%A4%A"]) expect(destinationOf(location)).toEqual({ view: "section", section: "activity" });
  });

  test("derives each destination and its parameters from the location", () => {
    expect(destinationOf("/settings")).toEqual({ view: "section", section: "settings" });
    expect(destinationOf("/assistants")).toEqual({ view: "section", section: "assistants" });
    expect(destinationOf("/assistant/default")).toEqual({ view: "assistant", id: "default" });
    expect(destinationOf("/integration/mail%20box")).toEqual({ view: "integration", id: "mail box" });
    expect(destinationOf("/tool/mail/send%20draft?to=a%40b.example&subject=Hi%20there")).toEqual({
      view: "tool",
      integration: "mail",
      name: "send draft",
      inputs: [
        ["to", "a@b.example"],
        ["subject", "Hi there"],
      ],
    });
  });

  test("writes a path that reads back as the same destination", () => {
    const tool = { view: "tool", integration: "a/b", name: "c?d", inputs: [["x y", "1&2"]] } as const;
    expect(destinationOf(pathOf(tool))).toEqual(tool);
  });
});

describe("an ownmcp link", () => {
  test("opens an integration, and a tool of the device catalog with its inputs filled in", () => {
    const installed = (integration: string, name: string) => integration === "mail" && name === "send";
    expect(linkPath("ownmcp://integration/mail", noInstalledTools)).toBe("/integration/mail");
    expect(linkPath("ownmcp://tool/mail/send?to=a%40b.example&body=hello", installed)).toBe("/tool/mail/send?to=a%40b.example&body=hello");
    expect(linkPath("ownmcp://tool/mail/delete?id=1", installed)).toBeUndefined();
  });

  test("opens no tool while the device catalog holds none", () => {
    expect(linkPath("ownmcp://tool/mail/send?to=a%40b.example", noInstalledTools)).toBeUndefined();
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
    ])
      expect(linkPath(link, installed)).toBeUndefined();
  });

  test("keeps repeated fields, a plus as a space and an escaped plus", () => {
    expect(linkPath("ownmcp://tool/mail/send?tag=a&tag=b+c&sum=1%2B1", () => true)).toBe("/tool/mail/send?tag=a&tag=b+c&sum=1%2B1");
    expect(destinationOf("/tool/mail/send?tag=a&tag=b+c&sum=1%2B1")).toEqual({
      view: "tool",
      integration: "mail",
      name: "send",
      inputs: [
        ["tag", "a"],
        ["tag", "b c"],
        ["sum", "1+1"],
      ],
    });
  });

  test("opens nothing for another scheme, a section or an unknown destination", () => {
    for (const link of ["https://tool/mail/send", "ownmcp://settings", "ownmcp://call/mail/send", "ownmcp://tool/mail", "ownmcp:///", "ownmcp:///example/integration/mail", "ownmcp:////example/integration/mail", "not a link"]) expect(linkPath(link, () => true)).toBeUndefined();
  });
});
