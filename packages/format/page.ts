import { Schema } from "effect";

export const Name = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u));
export const Positive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const Css = Schema.NonEmptyString;
const PathTemplate = Schema.String;

const Region = Schema.Struct({
  select: Css,
  omit: Schema.optionalKey(Schema.NonEmptyArray(Css)),
  characters: Positive,
});
export type Region = typeof Region.Type;

const PageLink = Schema.Union([
  Schema.Struct({ kind: Name, select: Schema.optionalKey(Css), path: PathTemplate, query: Schema.optionalKey(Schema.NonEmptyString) }),
  Schema.Struct({ kind: Name, select: Css, outside: Schema.Struct({ unwrap: Schema.optionalKey(Schema.NonEmptyArray(Schema.Struct({ path: PathTemplate, query: Schema.NonEmptyString }))) }) }),
  Schema.Struct({ kind: Name, replies: Schema.NonEmptyArray(Schema.String.check(Schema.isPattern(/^urn:[a-z]+:[A-Za-z]+:$/u))) }),
]);
export type PageLink = typeof PageLink.Type;

const PageSign = Schema.Union([Schema.Struct({ select: Css }), Schema.Struct({ landing: PathTemplate })]);
export type PageSign = typeof PageSign.Type;

const Entries = Schema.Struct({
  select: Css,
  within: Schema.optionalKey(Css),
  button: Schema.optionalKey(Css),
  perLoad: Positive,
  limit: Schema.optionalKey(Schema.String),
  most: Positive,
});
export type Entries = typeof Entries.Type;

export const Page = Schema.Struct({
  regions: Schema.Record(Name, Region),
  fields: Schema.optionalKey(Schema.Record(Name, Css)),
  links: Schema.optionalKey(Schema.NonEmptyArray(PageLink)),
  landing: Schema.optionalKey(Schema.NonEmptyArray(PathTemplate)),
  absent: Schema.optionalKey(Schema.NonEmptyArray(PageSign)),
  entries: Schema.optionalKey(Entries),
  quiet: Schema.optionalKey(Schema.Struct({ forMs: Positive, withinMs: Positive })),
});
export type Page = typeof Page.Type;

const Section = Schema.Struct({
  description: Schema.NonEmptyString,
  operation: Name,
  region: Schema.optionalKey(Name),
});
export type Section = typeof Section.Type;

const Head = Schema.Union([
  Schema.Struct({ as: Name, input: Schema.String, name: Schema.optionalKey(Name) }),
  Schema.Struct({ as: Name, input: Schema.String, operation: Name, id: Schema.String }),
]);
export type Head = typeof Head.Type;

export const SectionsTask = Schema.Struct({
  kind: Schema.Literal("sections"),
  head: Head,
  sections: Schema.Record(Name, Section),
  default: Schema.Array(Name),
  class: Schema.optionalKey(Name),
});
export type SectionsTask = typeof SectionsTask.Type;

export const NotReadReason = Schema.Literals(["not_asked", "call_limit", "time", "minute_limit", "daily_limit", "not_on_page", "page_changed"]);
export type NotReadReason = typeof NotReadReason.Type;

export const PageLinkRead = Schema.Struct({ kind: Schema.String, name: Schema.String, id: Schema.optionalKey(Schema.String), url: Schema.optionalKey(Schema.String) });
export const RegionRead = Schema.Struct({ text: Schema.String, links: Schema.Array(PageLinkRead), cut: Schema.optionalKey(Schema.Literal(true)) });
export type RegionRead = typeof RegionRead.Type;

export interface PageRead {
  readonly landing: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly regions: Readonly<Record<string, RegionRead>>;
  readonly entries: number;
}
