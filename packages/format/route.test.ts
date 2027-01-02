import { describe, expect, test } from "bun:test";
import { Result } from "effect";
import { routeOf } from "./route.ts";

const origin = "https://site.example";
const routed = (template: string, value: string) => {
  const route = routeOf(origin, template, () => value);
  return Result.isSuccess(route) ? `${route.success.origin}${route.success.pathname}` : route.failure.reason;
};

describe("routeOf", () => {
  test("keeps each slot value inside one path segment of the declared origin", () => {
    expect(routed("/api/{id}", "/evil.example/x")).toBe("https://site.example/api/%2Fevil.example%2Fx");
    expect(routed("/{id}/x", "/evil.example")).toBe("https://site.example/%2Fevil.example/x");
    expect(routed("/{id}/x", "//evil.example")).toBe("https://site.example/%2F%2Fevil.example/x");
    expect(routed("/{id}", "https://evil.example")).toBe("https://site.example/https%3A%2F%2Fevil.example");
    expect(routed("/api/{id}", "%2F")).toBe("https://site.example/api/%252F");
    expect(routed("/api/{id}.json", "a b?#")).toBe("https://site.example/api/a%20b%3F%23.json");
  });

  test("refuses a value that empties a segment or makes it a dot segment", () => {
    expect(routed("/{segment}/example.org", "")).toBe("emptySegment");
    expect(routed("/api/{id}", "..")).toBe("dotSegment");
    expect(routed("/api/{id}", ".")).toBe("dotSegment");
    expect(routed("/api/{id}/x", "")).toBe("emptySegment");
    for (const value of ["x/../receipts", "..\\receipts", "./receipts", "..;", "..;/receipts", "x/..;v=1/receipts", ".\t./receipts"]) expect(routed("/api/{id}", value)).toBe("dotSegment");
    expect(routed("/api/{id}", "a;b/c..;d")).toBe("https://site.example/api/a%3Bb%2Fc..%3Bd");
    expect(routed("/api/x%2F{id}", "..")).toBe("dotSegment");
    expect(routed("/api/{id}", "a..b/c")).toBe("https://site.example/api/a..b%2Fc");
  });

  test("refuses a value that is not well-formed text", () => {
    expect(routed("/api/{id}", "\uD800")).toBe("malformedValue");
  });

  test("refuses a URL whose parsed path differs from the built path", () => {
    expect(routed("/\t/{id}@site.example/x", "alice")).toBe("reinterpreted");
    expect(routed("/api/%2e{id}/messages", ".")).toBe("dotSegment");
    expect(routed("/api/%2e{id}/messages", "x")).toBe("https://site.example/api/%2ex/messages");
  });

  test("refuses a template that leaves the origin with no slot value involved", () => {
    expect(routed("/\t/evil.example/x", "unused")).toBe("foreignOrigin");
  });
});
