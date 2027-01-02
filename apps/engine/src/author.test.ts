import { describe, expect, test } from "bun:test";
import { opensInAccount, opensOnWebsite } from "./author.ts";

const nothing = new Set<string>();

describe("the addresses a recording in an account may open", () => {
  const opens = opensInAccount({ origins: new Set(["https://www.shop.example", "https://api.pay.example", "http://127.0.0.1:8787"]), named: new Set(["http://127.0.0.1:8787", "http://127.0.0.1:8788"]) });

  test.each([
    ["an origin of its recipe", "https://www.shop.example/next", true],
    ["the same host without www", "https://shop.example/", true],
    ["another origin of its recipe", "https://api.pay.example/card", true],
    ["a host below it that the recipe does not name", "https://help.shop.example/", false],
    ["another website", "https://mail.example/", false],
    ["its own host without encryption", "http://shop.example/", false],
    ["an address with a user name", "https://ann@shop.example/", false],
    ["a local website of its recipe", "http://127.0.0.1:8787/next", true],
    ["a local website of another recipe", "http://127.0.0.1:8788/", false],
  ] as const)("%s: %s", (_, address, isOpen) => {
    expect(opens(address)).toBe(isOpen);
  });
});

describe("the addresses a recording without an account may open", () => {
  const named = new Set(["http://127.0.0.1:8787", "http://127.0.0.1:8788"]);
  const website = (isSealed: boolean, start = "https://www.shop.example/orders", ofAccounts: ReadonlySet<string> = nothing) => opensOnWebsite({ start, named, ofAccounts: () => ofAccounts, isSealed: () => isSealed });

  test.each([
    ["the website itself", "https://www.shop.example/next", true, true],
    ["the same host without www", "https://shop.example/", true, true],
    ["a host below it", "https://help.shop.example/", true, true],
    ["a host that only ends alike", "https://myshop.example/", true, false],
    ["a host above it", "https://example.com/", true, false],
    ["another website", "https://mail.example/", true, false],
    ["its own host without encryption", "http://shop.example/", false, false],
    ["the own network", "https://192.168.1.1/", false, false],
    ["a name of the own network", "https://router/", false, false],
  ] as const)("%s: %s", (_, address, isOpenBefore, isOpenAfter) => {
    expect([website(false)(address), website(true)(address)]).toEqual([isOpenBefore, isOpenAfter]);
  });

  test("a website that only the registry names opens on its own port alone once the person signed in", () => {
    const local = website(true, "http://127.0.0.1:8787/");
    expect([local("http://127.0.0.1:8787/next"), local("http://127.0.0.1:8788/"), local("http://127.0.0.1:9000/")]).toEqual([true, false, false]);
  });

  test.each(["https://www.linkedin.com/feed", "https://linkedin.com/", "https://de.linkedin.com/", "https://linkedin.com:8443/", "https://www.linkedin.com./"])("a website where the person has an account stays closed, with and without www: %s", (address) => {
    expect([website(false, "https://shop.example/", new Set(["https://www.linkedin.com"]))(address), website(true, "https://www.linkedin.com/")(address)]).toEqual([false, true]);
  });
});
