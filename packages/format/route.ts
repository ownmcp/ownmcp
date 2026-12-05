import { Result, Schema } from "effect";

export class RouteRefused extends Schema.TaggedError<RouteRefused>()("RouteRefused", {
  reason: Schema.Literals(["emptySegment", "dotSegment", "malformedValue", "unparsable", "foreignOrigin", "reinterpreted"]),
}) {}

const placeholder = /\{([^{}]*)\}/gu;

const segmentOf = (template: string, valueOf: (slot: string) => string): Result.Result<string, RouteRefused> => {
  const values = [...template.matchAll(placeholder)].map(([, name = ""]) => valueOf(name));
  if (values.some((value) => !value.isWellFormed())) return Result.fail(new RouteRefused({ reason: "malformedValue" }));
  const pending = [...values];
  const segment = template.replaceAll(placeholder, () => encodeURIComponent(pending.shift() ?? ""));
  if (values.length > 0 && segment === "") return Result.fail(new RouteRefused({ reason: "emptySegment" }));
  if (values.length > 0 && (segment === "." || segment === "..")) return Result.fail(new RouteRefused({ reason: "dotSegment" }));
  return Result.succeed(segment);
};

export const routeOf = (origin: string, template: string, valueOf: (slot: string) => string): Result.Result<URL, RouteRefused> =>
  Result.flatMap(Result.all(template.split("/").map((segment) => segmentOf(segment, valueOf))), (segments) => {
    const path = segments.join("/");
    if (!URL.canParse(path, origin)) return Result.fail(new RouteRefused({ reason: "unparsable" }));
    const url = new URL(path, origin);
    if (url.origin !== origin) return Result.fail(new RouteRefused({ reason: "foreignOrigin" }));
    return url.pathname === path ? Result.succeed(url) : Result.fail(new RouteRefused({ reason: "reinterpreted" }));
  });

export const hostileSlotValues = ["/evil.example", "//evil.example", "https://evil.example", "..", "%2F", ""] as const;
