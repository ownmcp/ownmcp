import type { IncomingMessage, ServerResponse } from "node:http";
import { Duration, Effect, Option, Stream } from "effect";
import { type HttpServerRequest, HttpServerResponse } from "effect/http";
import { type Card, entries, type Entry, type Kind, type Link, postAt } from "./entries.ts";
import { accounts, type ArrivedAt, sessionCookie, type State } from "./state.ts";

const uncached = { "cache-control": "no-store" };

const escaped = (text: string) => text.replace(/[&<>"]/gu, (character) => `&#${character.codePointAt(0)};`);

const htmlOf = (title: string, text: string, beside = "") =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escaped(title)}</title></head><body><main><h1>${escaped(title)}</h1>${text}</main>${beside}</body></html>`;

const page = (title: string, text: string, beside = "") => HttpServerResponse.html(htmlOf(title, text, beside)).pipe(HttpServerResponse.setHeaders(uncached));

const notFound = HttpServerResponse.setStatus(page("Not found", ""), 404);

const sent = (location: string) => HttpServerResponse.redirect(location, { status: 302, headers: uncached });

const numberIn = (query: URLSearchParams, name: string, fallback: number) => {
  const value = query.get(name);
  return value !== null && /^\d{1,5}$/u.test(value) ? Number(value) : fallback;
};

const pressed = (script: string) => `<button id="go">Continue</button><script>document.querySelector("#go").addEventListener("click", () => { ${script} });</script>`;

const linked = (to: string, more = "") => `<a id="go" href="${to}" ${more}>Continue</a>`;

const posted = (to: string, more = "") => `<form method="post" action="${to}" ${more}><button id="go">Continue</button></form>`;

export const waysToLeave = {
  link: linked,
  location: (to: string) => pressed(`location.href = "${to}"`),
  refresh: (to: string) => pressed(`document.head.append(Object.assign(document.createElement("meta"), { httpEquiv: "refresh", content: "0; url=${to}" }))`),
  form: posted,
  tab: (to: string) => linked(to, `target="_blank"`),
  "tab-with-opener": (to: string) => linked(to, `target="_blank" rel="opener"`),
  "tab-of-form": (to: string) => posted(to, `target="_blank"`),
  open: (to: string) => pressed(`open("${to}")`),
  "open-without-opener": (to: string) => pressed(`open("${to}", "_blank", "noopener")`),
  "open-empty": (to: string) => pressed(`const tab = open("about:blank"); setTimeout(() => { if (tab !== null) tab.location.href = "${to}"; }, 50)`),
  download: linked,
  frame: (to: string) => pressed(`document.querySelector("main").append(Object.assign(document.createElement("iframe"), { src: "${to}" }))`),
} as const;

export type WayToLeave = keyof typeof waysToLeave;

const isWay = (name: string): name is WayToLeave => Object.hasOwn(waysToLeave, name);

const targetOf = (query: URLSearchParams, arrival: string, secondOrigin: string) => {
  const to = query.get("to") ?? "second";
  if (/^\/(?!\/)[\w/-]*$/u.test(to)) return to;
  return new Map([["own", arrival], ["hops", `/reading/hops?to=${arrival}`], ["second", `${secondOrigin}${arrival}`]]).get(to);
};

const leaving = (way: string, query: URLSearchParams, secondOrigin: string) => {
  if (!isWay(way)) return notFound;
  const arrival = way === "download" ? "/reading/file" : "/reading/arrived";
  const to = targetOf(query, arrival, secondOrigin);
  if (to === undefined) return notFound;
  const starts = query.get("on") === "load" ? `<script>setTimeout(() => document.querySelector("#go").click(), ${numberIn(query, "after", 100)})</script>` : "";
  return page("Leaving", `<p>Begun</p>${waysToLeave[way](to)}${starts}`);
};

const arrivalOf = (query: URLSearchParams) => (query.get("to") === "/reading/file" ? "/reading/file" : "/reading/arrived");

const file = () => HttpServerResponse.text("file", { headers: { ...uncached, "content-disposition": 'attachment; filename="reading.txt"' } });

const refusals = new Map([
  [404, "This page does not exist"],
  [429, "Too many requests"],
  [999, "Request denied"],
]);

const refusalIn = (query: URLSearchParams) => {
  const [status, after] = [numberIn(query, "status", 404), query.get("retry-after")];
  const title = refusals.get(status);
  return title === undefined ? undefined : { status, title, headers: { ...uncached, ...(after !== null && /^[\w ,:-]+$/u.test(after) ? { "retry-after": after } : {}) } };
};

const largestOfBun = 599;

const landing = (query: URLSearchParams, secondOrigin: string) => {
  if (!query.has("status")) return undefined;
  if (query.get("status") === "302") {
    const to = targetOf(query, "/reading/arrived", secondOrigin);
    return to === undefined ? notFound : sent(to);
  }
  const refusal = refusalIn(query);
  return refusal === undefined || refusal.status > largestOfBun ? notFound : page(refusal.title, "").pipe(HttpServerResponse.setStatus(refusal.status), HttpServerResponse.setHeaders(refusal.headers));
};

const addressOf = ({ kind, id }: Link) => `/reading/${kind}/${id}`;

const anchor = (link: Link) => `<a href="${addressOf(link)}?from=card">${escaped(link.name)}</a>`;

const cardText = ({ title, lines, links = [] }: Card) => `<h2>${escaped(title)}</h2>${lines.map((line) => `<p>${escaped(line)}</p>`).join("")}${links.map((link) => `<p>${anchor(link)}</p>`).join("")}`;

const isKind = (name: string): name is Kind => Object.hasOwn(entries, name);

const found = (kind: Kind, query: URLSearchParams): Entry => {
  const wanted = (query.get("q") ?? "").toLowerCase();
  const hits = Object.entries(entries[kind]).filter(([, { name, headline }]) => `${name} ${headline}`.toLowerCase().includes(wanted));
  const size = Math.max(numberIn(query, "size", 10), 1);
  const start = Math.max(numberIn(query, "page", 1) - 1, 0) * size;
  return { name: `Search ${kind}`, headline: `${hits.length} results`, sections: { results: hits.slice(start, start + size).map(([id, { name, headline }]) => ({ title: name, lines: [headline], links: [{ kind, id, name }] })) } };
};

const entryAt = (kind: string, id: string, query: URLSearchParams): Entry | undefined => {
  if (kind === "search") return isKind(id) ? found(id, query) : undefined;
  return isKind(kind) && Object.hasOwn(entries[kind], id) ? entries[kind][id] : undefined;
};

const cardsOf = (entry: Entry, section: string, query: URLSearchParams): readonly Card[] | undefined => {
  const own = Object.hasOwn(entry.sections, section) ? entry.sections[section] : undefined;
  if (own === undefined) return undefined;
  return Array.from({ length: Math.min(numberIn(query, "cards", own.length), 200) }, (_, index) => own[index] ?? { title: `Note ${index + 1}`, lines: [`Text of note ${index + 1}`] });
};

const firstSection = (entry: Entry) => Object.keys(entry.sections)[0] ?? "";

const beating = `<script>setInterval(() => fetch("/reading/beat"), 300);</script>`;

const streaming = `<script>fetch("/reading/stream").then((answer) => answer.text());</script>`;

const dialogs = new Map([
  ["alert", `<script>addEventListener("load", () => setTimeout(() => alert("Are you still there?")));</script>`],
  ["beforeunload", `<script>addEventListener("beforeunload", (event) => event.preventDefault());</script>`],
]);

const extrasIn = (query: URLSearchParams, secondOrigin: string) =>
  [query.has("beats") ? beating : "", query.has("streams") ? streaming : "", query.has("measured") ? `<img src="${secondOrigin}/reading/pixel" alt="">` : "", dialogs.get(query.get("dialog") ?? "") ?? ""].join("");

const filling = `<script>
addEventListener("load", () => {
  const { start, inTurn } = document.querySelector("#cards").dataset;
  const fill = async (place) => { place.innerHTML = await (await fetch(place.dataset.card)).text(); };
  setTimeout(async () => {
    const places = [...document.querySelectorAll("[data-card]")];
    if (inTurn === undefined) await Promise.all(places.map(fill));
    else for (const place of places) await fill(place);
  }, Number(start));
});
</script>`;

type Names = readonly string[];

const entryPage = (entry: Entry, names: Names, query: URLSearchParams, viewer: string, secondOrigin: string) => {
  const section = names[2] ?? firstSection(entry);
  const cards = cardsOf(entry, section, query);
  if (cards === undefined) return notFound;
  const places = cards.map((_, index) => `<section data-card="/reading/cards/${names.join("/")}?${escaped(new URLSearchParams([...query, ["card", String(index)]]).toString())}"></section>`);
  const beside = entry.beside === undefined ? "" : `<aside><h2>Similar people</h2>${entry.beside.map((link) => `<p>${anchor(link)}</p>`).join("")}</aside>`;
  return page(
    entry.name,
    `<p>${escaped(entry.headline)}</p><p>Seen by ${viewer}</p><p hidden>Hidden by an attribute</p><p style="visibility: hidden">Hidden by a style</p>
<div id="cards" data-start="${numberIn(query, "start", 0)}"${query.has("in-turn") ? " data-in-turn" : ""}>${places.join("")}</div>${cards.length === 0 ? "<p>Nothing to see for now</p>" : filling}`,
    `${beside}${extrasIn(query, secondOrigin)}`,
  );
};

const listed = (query: URLSearchParams) => {
  const from = numberIn(query, "from", 0);
  const size = Math.min(numberIn(query, "size", 10), 100);
  const end = Math.min(from + size, query.has("end") ? numberIn(query, "end", 0) : Number.MAX_SAFE_INTEGER);
  return Array.from({ length: Math.max(end - from, 0) }, (_, index) => `<article>${cardText(postAt(from + index, query.has("foreign")))}</article>`).join("");
};

const growing = `<script>
const list = document.querySelector("#list");
const { by, rest } = list.dataset;
const box = by === "box" ? list : document.scrollingElement;
let isLoading = false;
const grow = async () => {
  if (isLoading) return;
  isLoading = true;
  const more = await (await fetch("/reading/cards/list?from=" + list.querySelectorAll("article").length + "&" + rest)).text();
  document.querySelector("#more").insertAdjacentHTML("beforebegin", more);
  isLoading = more === "";
};
const isNear = () => box.scrollTop + box.clientHeight > box.scrollHeight - 200;
if (by === "view") new IntersectionObserver(([entry]) => entry.isIntersecting && grow(), { rootMargin: "200px" }).observe(document.querySelector("#more"));
else (by === "box" ? list : window).addEventListener("scroll", () => isNear() && grow());
</script>`;

const listPage = (query: URLSearchParams, secondOrigin: string) => {
  const by = query.get("by") ?? "window";
  if (!["box", "view", "window"].includes(by)) return notFound;
  const rest = new URLSearchParams([...query].filter(([name]) => name !== "from"));
  const look = by === "box" ? ` style="height: 400px; overflow-y: scroll"` : "";
  return page("Posts", `<div id="list" data-by="${by}" data-rest="${escaped(rest.toString())}"${look}>${listed(query)}<div id="more" style="height: 1px"></div></div>${growing}`, extrasIn(query, secondOrigin));
};

const late = (query: URLSearchParams) => Effect.sleep(Duration.millis(numberIn(query, "delay", 0)));

const card = ([kind = "", id = "", section]: Names, query: URLSearchParams) => {
  const entry = entryAt(kind, id, query);
  const own = entry === undefined ? undefined : cardsOf(entry, section ?? firstSection(entry), query)?.[numberIn(query, "card", 0)];
  const answer = own === undefined ? notFound : HttpServerResponse.html(cardText(own)).pipe(HttpServerResponse.setHeaders(uncached));
  return answer;
};

const cardAt = (names: Names, query: URLSearchParams) => (names[0] === "list" ? HttpServerResponse.html(listed(query)).pipe(HttpServerResponse.setHeaders(uncached)) : card(names, query));

const entryOr = (state: State, request: HttpServerRequest.HttpServerRequest, names: Names, query: URLSearchParams, secondOrigin: string) =>
  Effect.map(state.session(request.cookies[sessionCookie]), (session) => {
    if (Option.isNone(session) && query.has("signed-in")) return sent("/login");
    const [kind = "", id = ""] = names;
    const entry = entryAt(kind, id, query);
    if (entry === undefined) return kind === "search" ? notFound : sent("/404");
    return entryPage(entry, names, query, Option.match(session, { onNone: () => "nobody signed in", onSome: ({ account }) => accounts[account] }), secondOrigin);
  });

const answered = (at: ArrivedAt, [kind = "", name = ""]: Names, query: URLSearchParams, secondOrigin: string) => {
  if (kind === "file") return file();
  if (kind === "arrived" || at === "second") return page("Arrived", `<p>At the ${at} origin</p>`);
  if (kind === "list") return listPage(query, secondOrigin);
  if (kind === "beat") return HttpServerResponse.empty({ status: 204 });
  if (kind === "leaving") return leaving(name, query, secondOrigin);
  if (kind === "hops") return sent(`/reading/hop?to=${arrivalOf(query)}`);
  if (kind === "hop") return sent(`${secondOrigin}${arrivalOf(query)}`);
  return notFound;
};

const begun = (state: State, hold: string, first: string) =>
  HttpServerResponse.stream(Stream.encodeText(Stream.concat(Stream.make(first), Stream.fromEffect(Effect.as(state.stalls(hold), "")))), { contentType: "text/html; charset=utf-8", headers: uncached });

const answer = (state: State, at: ArrivedAt, secondOrigin: string, request: HttpServerRequest.HttpServerRequest, { pathname, searchParams }: URL) =>
  Effect.gen(function* () {
    const names = pathname.split("/").slice(2).filter((name) => name !== "");
    const [kind = ""] = names;
    if (at === "second") return answered(at, names, searchParams, secondOrigin);
    if (kind === "stream") return begun(state, "stream", "begun");
    const holds = searchParams.get("holds");
    if (kind === "cards") {
      yield* holds === "card" ? state.stalls("card") : late(searchParams);
      return cardAt(names.slice(1), searchParams);
    }
    if (holds === "answer") yield* state.stalls("answer");
    if (holds === "body") return begun(state, "body", `<!doctype html><html lang="en"><head><title>Begun</title></head><body><main><h1>Begun</h1>${" ".repeat(4096)}`);
    const landed = landing(searchParams, secondOrigin);
    if (landed !== undefined) return landed;
    return isKind(kind) || kind === "search" ? yield* entryOr(state, request, names, searchParams, secondOrigin) : answered(at, names, searchParams, secondOrigin);
  });

const arrived = (state: State, at: ArrivedAt, method: string, url: URL, headers: Readonly<Record<string, string | readonly string[] | undefined>>) =>
  state.arrive({ at, method, path: url.pathname, query: url.search, destination: headers["sec-fetch-dest"]?.toString(), mode: headers["sec-fetch-mode"]?.toString(), time: Date.now() });

export const reading = (state: State, at: ArrivedAt, secondOrigin: string) => (request: HttpServerRequest.HttpServerRequest) => {
  const url = new URL(request.url, "http://site.invalid");
  return Effect.andThen(arrived(state, at, request.method, url, request.headers), answer(state, at, secondOrigin, request, url));
};

export const refusedByNode = (state: State, request: IncomingMessage, response: ServerResponse) => {
  const url = new URL(request.url ?? "/", "http://site.invalid");
  const { status, title, headers } = refusalIn(url.searchParams) ?? { status: 404, title: "Not found", headers: uncached };
  return Effect.andThen(
    arrived(state, "transport", request.method ?? "", url, request.headers),
    Effect.sync(() => {
      response.writeHead(status, { ...headers, "content-type": "text/html; charset=utf-8" });
      response.end(htmlOf(title, ""));
      return undefined;
    }),
  );
};
