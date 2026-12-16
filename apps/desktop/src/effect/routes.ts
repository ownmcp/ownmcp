import { Option, Schema } from "effect";
import { Route } from "effect/ui";

export const AppRoute = Route.union({
  Index: Route.make("/"),
  Inbox: Route.make("/inbox"),
  Message: Route.make("/inbox/:id", { params: { id: Schema.String } }),
  Settings: Route.make("/settings"),
  Apps: Route.make("/apps"),
  OpenApp: Route.make("/app/:id", { params: { id: Schema.String } }),
  NotFound: Route.make("/*"),
});

export type AppRoute = typeof AppRoute.Type;

export type Place = "default" | "settings";

export type Entry = string | { readonly place: Place };

const places: Record<Place, string> = { default: "/inbox", settings: "/settings" };

export const linkTarget = (entry: Entry): AppRoute | undefined => {
  if (typeof entry !== "string") return Option.getOrUndefined(AppRoute.parse(places[entry.place]));
  const url = URL.parse(entry);
  if (url === null || url.protocol !== "ownmcp:" || url.host === "" || url.search !== "" || url.hash !== "") return undefined;
  const route = Option.getOrUndefined(AppRoute.parse(`/${url.host}${url.pathname}`));
  return route === undefined || route._tag === "NotFound" || route._tag === "Index" ? undefined : route;
};
