import { Schema } from "effect";
import { Count, InputSlot, LookupSlot, Name, Positive, QueryEntry } from "./values.ts";

const Css = Schema.NonEmptyString;
const PathTemplate = Schema.String;

const Region = Schema.Struct({
  select: Css,
  omit: Schema.optionalKey(Schema.NonEmptyArray(Css).annotate({ description: "Text that changes inside an omitted element still keeps the page from becoming quiet." })),
  characters: Positive,
});
export type Region = typeof Region.Type;

const PageLink = Schema.Union([
  Schema.Struct({ kind: Name, select: Schema.optionalKey(Css), path: PathTemplate, query: Schema.optionalKey(Schema.NonEmptyString) }),
  Schema.Struct({ kind: Name, select: Css, outside: Schema.Struct({ unwrap: Schema.optionalKey(Schema.NonEmptyArray(Schema.Struct({ path: PathTemplate, query: Schema.NonEmptyString }))) }) }),
  Schema.Struct({ kind: Name, replies: Schema.NonEmptyArray(Schema.String.check(Schema.isPattern(/^urn:[a-z]+:[A-Za-z]+:$/u))) }),
  Schema.Struct({ kind: Name, select: Css, attributes: Schema.NonEmptyArray(Schema.Struct({ name: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/u)), after: Schema.optionalKey(Schema.NonEmptyString) })) }),
]);
export type PageLink = typeof PageLink.Type;

const PageSign = Schema.Union([Schema.Struct({ select: Css }), Schema.Struct({ landing: PathTemplate })]);
export type PageSign = typeof PageSign.Type;

const Entries = Schema.Struct({
  select: Css.annotate({ description: "A first entry that changes its text sets unsettled." }),
  within: Schema.optionalKey(Css.annotate({ description: "The element that scrolls and holds the list and the button, or the window if it does not scroll. It stands on every version of the page, an empty one too: if missing, unsettled is set." })),
  button: Schema.optionalKey(Css.annotate({ description: "A list with a button that was never there counts as unfinished." })),
  perLoad: Positive,
  limit: Schema.optionalKey(Schema.String),
  most: Positive,
});
export type Entries = typeof Entries.Type;

const Quiet = Schema.Struct({ forMs: Positive, withinMs: Positive });

export const Page = Schema.Struct({
  press: Schema.optionalKey(Css.annotate({ description: "The one element that is pressed after the page has loaded, such as Show all. The landing path and the regions count after the press." })),
  regions: Schema.Record(Name, Region),
  fields: Schema.optionalKey(Schema.Record(Name, Css)),
  links: Schema.optionalKey(Schema.NonEmptyArray(PageLink)),
  landing: Schema.optionalKey(Schema.NonEmptyArray(PathTemplate).annotate({ description: "The paths a page may end on, where * stands for one segment. Without them, only the path of its own address counts." })),
  absent: Schema.optionalKey(Schema.NonEmptyArray(PageSign)),
  entries: Schema.optionalKey(Entries),
  kept: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString).annotate({ description: "Query names that the site keeps in its address if it applies them. The answer names the input of one that is gone." })),
  quiet: Schema.optionalKey(Quiet),
  scroll: Schema.optionalKey(Css.annotate({ description: "The element that scrolls to load more, or the window if it does not scroll. It stands on every version of the page, an empty one too: if missing, unsettled is set. Scrolled once, at most 20 screens. Only for pages that keep what they have shown: rows that are reused or emptied need entries, or are lost without a sign." })),
  needed: Schema.optionalKey(Schema.NonEmptyArray(PathTemplate).annotate({ description: "The paths of the requests to the page's own origin that bring the content, * for one whole segment. A redirected request counts by its first address. Only these hold the page, besides scripts until loaded, and only their failure sets unsettled. Without them, all fetches of the page's own origin count." })),
}).annotate({
  description:
    "The reader does exactly what is declared here. Declare needed, scroll, and entries for a list that grows, with its button for more and within if a part of the page scrolls. An answer without unsettled may still miss text: undeclared loading on scroll, a part that loads only after scrolling rests for over about 150 ms, frames and shadow roots, text below a list whose limit is reached, columns that grow, entries with display: contents, a worker, a request the page itself gives up or one that starts after the quiet time without any sign. A dialog that opens while scrolling ends the read, and a Next disabled only by a class counts as a further page.",
});
export type Page = typeof Page.Type;

export const PagePaging = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("pageNumber"), page: Name, first: Schema.Literals([0, 1]), step: Schema.optionalKey(Positive) }),
  Schema.Struct({ kind: Schema.Literal("pager"), within: Css }),
]).pipe(Schema.toTaggedUnion("kind"));
export type PagePaging = typeof PagePaging.Type;

export const PageAddress = {
  origin: Schema.String,
  path: Schema.String,
  input: Schema.Json,
  request: Schema.optionalKey(Schema.Struct({ query: Schema.optionalKey(Schema.Array(QueryEntry)), slots: Schema.optionalKey(Schema.Record(Name, Schema.Union([InputSlot, LookupSlot]).pipe(Schema.toTaggedUnion("from")))) })),
};

export const Invalidates = Schema.Array(Schema.Struct({ entity: Name, key: Schema.String }));

export const Charge = {
  class: Name,
  furtherClasses: Schema.optionalKey(Schema.NonEmptyArray(Name)),
  weight: Positive,
  route: Name,
};

export const PageOperation = Schema.Struct({
  ...PageAddress,
  page: Page,
  paging: Schema.optionalKey(PagePaging),
  ...Charge,
  cache: Schema.optionalKey(Schema.Struct({ maxAge: Count, entity: Name, key: Schema.String })),
});
export type PageOperation = typeof PageOperation.Type;

const Section = Schema.Struct({
  description: Schema.NonEmptyString,
  page: Name,
  region: Schema.optionalKey(Name),
});
export type Section = typeof Section.Type;

const Head = Schema.Union([
  Schema.Struct({ as: Name, input: Schema.String, name: Schema.optionalKey(Name) }),
  Schema.Struct({ as: Name, input: Schema.String, operation: Name, id: Schema.String }),
]);
export type Head = typeof Head.Type;

export const PageTask = Schema.Struct({ kind: Schema.Literal("page"), page: Name, region: Schema.optionalKey(Name), lookup: Schema.optionalKey(Schema.Struct({ operation: Name, when: Schema.String })) });
export type PageTask = typeof PageTask.Type;

export const SectionsTask = Schema.Struct({
  kind: Schema.Literal("sections"),
  head: Head,
  sections: Schema.Record(Name, Section),
  default: Schema.Array(Name),
  class: Schema.optionalKey(Name),
});
export type SectionsTask = typeof SectionsTask.Type;

export const notReadReasons = ["not_asked", "call_limit", "time", "minute_limit", "daily_limit", "not_on_page", "page_changed"] as const;
export const NotReadReason = Schema.Literals(notReadReasons);
export type NotReadReason = typeof NotReadReason.Type;

export const PageLinkRead = Schema.Struct({ kind: Schema.String, name: Schema.String, id: Schema.optionalKey(Schema.String), url: Schema.optionalKey(Schema.String) });
export const RegionRead = Schema.Struct({ text: Schema.String, links: Schema.Array(PageLinkRead), cut: Schema.optionalKey(Schema.Literal(true)) });
export type RegionRead = typeof RegionRead.Type;

export const PageRead = Schema.Struct({
  landing: Schema.String,
  fields: Schema.Record(Schema.String, Schema.String),
  regions: Schema.Record(Schema.String, RegionRead),
  entries: Count,
  kept: Schema.optionalKey(Schema.Array(Schema.String)),
  unsettled: Schema.optionalKey(Schema.Literal(true)),
  further: Schema.optionalKey(Schema.Literal(true).annotate({ description: "The bar of page numbers shows that a page comes after this one." })),
});
export type PageRead = typeof PageRead.Type;

const segmentsOf = (path: string) => path.replace(/\/$/u, "").split("/");

export const landsOn = ({ landing }: Pick<Page, "landing">, address: string, pathname: string) =>
  (landing ?? [new URL(address).pathname]).some((template) => {
    const [expected, reached] = [segmentsOf(template), segmentsOf(pathname)];
    return expected.length === reached.length && expected.every((segment, index) => (landing !== undefined && segment === "*" ? reached[index] !== "" : segment === reached[index]));
  });
