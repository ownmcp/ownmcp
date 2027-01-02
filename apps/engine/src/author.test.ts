import { describe, expect, test } from "bun:test";
import { opensWithin } from "./author.ts";

describe("the addresses a recording with a sign-in may open", () => {
  const opens = opensWithin({ start: "https://www.shop.example/orders", origins: new Set(["https://api.pay.example"]), named: new Set(["http://127.0.0.1:8787"]) });

  test.each([
    ["the website itself", "https://www.shop.example/next", true],
    ["the same host without www", "https://shop.example/", true],
    ["a host below it", "https://help.shop.example/", true],
    ["an origin of its recipe", "https://api.pay.example/card", true],
    ["a host that only ends alike", "https://myshop.example/", false],
    ["a host above it", "https://example/", false],
    ["another website", "https://mail.example/", false],
    ["its own host without encryption", "http://shop.example/", false],
    ["an address with a user name", "https://ann@shop.example/", false],
    ["the own network", "https://192.168.1.1/", false],
    ["an origin of the registry that belongs to another website", "http://127.0.0.1:8787/", false],
  ] as const)("%s", (_, address, isOpen) => {
    expect(opens(address)).toBe(isOpen);
  });

  test("a website that only the registry names opens on its own port alone", () => {
    const local = opensWithin({ start: "http://127.0.0.1:8787/", origins: new Set(), named: new Set(["http://127.0.0.1:8787", "http://127.0.0.1:8788"]) });
    expect([local("http://127.0.0.1:8787/next"), local("http://127.0.0.1:8788/"), local("http://127.0.0.1:9000/")]).toEqual([true, false, false]);
  });
});
