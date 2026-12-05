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

  test("opens nothing for another scheme, a section or an unknown destination", () => {
    for (const link of ["https://tool/mail/send", "ownmcp://settings", "ownmcp://call/mail/send", "ownmcp://tool/mail", "ownmcp:///", "ownmcp:///example/integration/mail", "ownmcp:////example/integration/mail", "not a link"]) expect(linkPath(link, () => true)).toBeUndefined();
  });
});
