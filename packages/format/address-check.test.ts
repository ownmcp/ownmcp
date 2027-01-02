import { describe, expect, test } from "bun:test";
import { publicOrigin } from "./document.ts";

describe("an address that a recording may open", () => {
  test.each([
    ["https://example.com/a?b=1#c", "https://example.com"],
    ["https://EXAMPLE.com:443/", "https://example.com"],
    ["https://shop.example.co.uk:8443/cart", "https://shop.example.co.uk:8443"],
    ["https://bücher.example/", "https://xn--bcher-kva.example"],
    ["https://localhost.example/", "https://localhost.example"],
    ["https://mylocal/../", undefined],
    ["http://example.com/", undefined],
    ["https://someone@example.com/", undefined],
    ["https://someone:word@example.com/", undefined],
    ["https://192.168.1.1/", undefined],
    ["https://192.168.1.1./", undefined],
    ["https://0xc0a80101/", undefined],
    ["https://3232235777/", undefined],
    ["https://8.8.8.8/", undefined],
    ["https://[::1]/", undefined],
    ["https://[::ffff:192.168.1.1]/", undefined],
    ["https://localhost/", undefined],
    ["https://localhost./", undefined],
    ["https://app.localhost/", undefined],
    ["https://printer.local/", undefined],
    ["https://printer.LOCAL./", undefined],
    ["https://wiki.internal/", undefined],
    ["https://nas.home.arpa/", undefined],
    ["https://router/", undefined],
    ["file:///etc/passwd", undefined],
    ["chrome://settings/", undefined],
    ["javascript:alert(1)", undefined],
    ["data:text/html,a", undefined],
    ["example.com", undefined],
  ])("%s gives %s", (address, origin) => {
    expect(publicOrigin(address)).toBe(origin);
  });

  test("an origin that a recipe names opens, and its neighbours stay closed", () => {
    const named = new Set(["http://127.0.0.1:8787"]);
    expect(publicOrigin("http://127.0.0.1:8787/messages", named)).toBe("http://127.0.0.1:8787");
    expect(publicOrigin("http://127.0.0.1:8789/", named)).toBeUndefined();
    expect(publicOrigin("https://127.0.0.1:8787/", named)).toBeUndefined();
    expect(publicOrigin("http://someone@127.0.0.1:8787/", named)).toBeUndefined();
    expect(publicOrigin("https://example.com/", named)).toBe("https://example.com");
  });
});
