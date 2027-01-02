import { Schema } from "effect";

export type Headers = Readonly<Record<string, string>>;

export const HeaderFields = Schema.Record(Schema.String, Schema.String);

const headerIn = (headers: Headers, name: string) => Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];

export const typeOf = (headers: Headers) => headerIn(headers, "content-type");

export const lengthOf = (headers: Headers) => {
  const length = headerIn(headers, "content-length")?.trim();
  return length !== undefined && /^\d{1,15}$/u.test(length) ? Number(length) : undefined;
};

export const declaresBody = (headers: Headers) => {
  const length = headerIn(headers, "content-length");
  return length !== undefined && Number(length) !== 0;
};

export const keptHeaders: ReadonlySet<string> = new Set(["accept", "accept-language", "content-type", "content-language", "x-requested-with", "next-action"]);

export const keptAnswers: ReadonlySet<string> = new Set([
  ...["age", "allow", "cache-control", "content-language", "content-location", "content-type", "date", "expires", "last-modified", "link", "location", "ratelimit", "ratelimit-policy", "refresh", "retry-after", "vary"],
  ...["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"],
]);
