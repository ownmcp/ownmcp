import { Effect } from "effect";
import { type HttpServerRequest, HttpServerResponse } from "effect/http";
import type { ArrivedAt, State } from "./state.ts";

const uncached = { "cache-control": "no-store" };

const page = (title: string, text: string) =>
  HttpServerResponse.html(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><main><h1>${title}</h1>${text}</main></body></html>`).pipe(HttpServerResponse.setHeaders(uncached));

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

const leaving = (way: string, query: URLSearchParams, secondOrigin: string) => {
  if (!isWay(way)) return notFound;
  const arrival = way === "download" ? "/reading/file" : "/reading/arrived";
  const to = { own: arrival, hops: `/reading/hops?to=${arrival}`, second: `${secondOrigin}${arrival}` }[query.get("to") ?? "second"];
  if (to === undefined) return notFound;
  const starts = query.get("on") === "load" ? `<script>setTimeout(() => document.querySelector("#go").click(), ${numberIn(query, "after", 100)})</script>` : "";
  return page("Leaving", `<p>Begun</p>${waysToLeave[way](to)}${starts}`);
};

const arrivalOf = (query: URLSearchParams) => (query.get("to") === "/reading/file" ? "/reading/file" : "/reading/arrived");

const file = () => HttpServerResponse.text("file", { headers: { ...uncached, "content-disposition": 'attachment; filename="reading.txt"' } });

const answered = (at: ArrivedAt, [kind = "", name = ""]: readonly string[], query: URLSearchParams, secondOrigin: string) => {
  if (kind === "file") return file();
  if (kind === "arrived" || at === "second") return page("Arrived", `<p>At the ${at} origin</p>`);
  if (kind === "leaving") return leaving(name, query, secondOrigin);
  if (kind === "hops") return sent(`/reading/hop?to=${arrivalOf(query)}`);
  if (kind === "hop") return sent(`${secondOrigin}${arrivalOf(query)}`);
  return notFound;
};

export const reading = (state: State, at: ArrivedAt, secondOrigin: string) => (request: HttpServerRequest.HttpServerRequest) => {
  const { pathname, search, searchParams } = new URL(request.url, "http://site.invalid");
  const { "sec-fetch-dest": destination, "sec-fetch-mode": mode } = request.headers;
  return Effect.as(
    state.arrive({ at, method: request.method, path: pathname, query: search, destination, mode, time: Date.now() }),
    answered(at, pathname.split("/").slice(2), searchParams, secondOrigin),
  );
};
