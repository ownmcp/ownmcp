import { Option, Schema } from "effect";
import { Route } from "effect/ui";
import { loadSaved } from "./saved.ts";

export const hasInbox = import.meta.env.MODE !== "production";

const inbox = {
  Inbox: Route.make("/inbox"),
  Message: Route.make("/inbox/:id", { params: { id: Schema.String } }),
};

const released = {
  Activity: Route.make("/activity"),
  AccountActivity: Route.make("/activity/:account", { params: { account: Schema.String } }),
  Accounts: Route.make("/accounts"),
  Account: Route.make("/accounts/:selector", { params: { selector: Schema.String } }),
  Recording: Route.make("/accounts/:selector/recordings/:recording", { params: { selector: Schema.String, recording: Schema.String } }),
  Assistants: Route.make("/assistants"),
  Registration: Route.make("/assistants/:registration", { params: { registration: Schema.String } }),
  RegistrationIntegration: Route.make("/assistants/:registration/:integration", { params: { registration: Schema.String, integration: Schema.String } }),
  Assistant: Route.make("/assistant/:id", { params: { id: Schema.String } }),
  AssistantIntegration: Route.make("/assistant/:id/:integration", { params: { id: Schema.String, integration: Schema.String } }),
  Integration: Route.make("/integration/:id", { params: { id: Schema.String } }),
  Tool: Route.make("/tool/:integration/:name", { params: { integration: Schema.String, name: Schema.String } }),
  Settings: Route.make("/settings"),
  Access: Route.make("/settings/access"),
  Storage: Route.make("/settings/storage"),
  PrivateNetwork: Route.make("/settings/private-network"),
  ConnectionDetails: Route.make("/settings/connection-details"),
  AccessIntegration: Route.make("/settings/access/:integration", { params: { integration: Schema.String } }),
  Apps: Route.make("/apps"),
  OpenApp: Route.make("/app/:id", { params: { id: Schema.String } }),
  NotFound: Route.make("/*"),
};

const places: typeof inbox & typeof released = hasInbox ? { ...inbox, ...released } : (released as typeof inbox & typeof released);

const Places = Route.union(places);

export const home = () => {
  const saved = Option.getOrUndefined(Places.parse(loadSaved().location));
  return saved === undefined || saved._tag === "NotFound" ? Places.Accounts() : saved;
};

export const AppRoute = Route.union(places, Route.redirect("/", home));

export type AppRoute = typeof AppRoute.Type;

export type Inputs = ReadonlyArray<readonly [string, string]>;

const decoded = (part: string) => {
  try {
    return decodeURIComponent(part.replaceAll("+", " "));
  } catch {
    return undefined;
  }
};

export const inputsOf = (location: string): Inputs | undefined => {
  const at = location.indexOf("?");
  const inputs = (at < 0 ? "" : location.slice(at + 1))
    .split("&")
    .filter((pair) => pair !== "")
    .map((pair) => {
      const [key = "", ...value] = pair.split("=");
      return [decoded(key), decoded(value.join("="))] as const;
    });
  return inputs.every((input): input is readonly [string, string] => input[0] !== undefined && input[0] !== "" && input[1] !== undefined) ? inputs : undefined;
};

export type Place = "default" | "settings";

export type Entry = string | { readonly place: Place };

export type ToolLink = { readonly integration: string; readonly name: string; readonly inputs: Inputs };

export type ListedTools = (tool: ToolLink) => boolean;

export const noListedTools: ListedTools = () => false;

const placePaths: Record<Place, string> = { default: "/", settings: AppRoute.Settings.href() };

const readsBack = (location: string) => {
  const url = URL.parse(location, "http://ownmcp.invalid");
  return url !== null && `${url.pathname}${url.search}` === location;
};

type Destination = { readonly location: string; readonly tool: ToolLink | undefined };

const withoutWindowsSlash = (entry: string) => entry.replace(/^(ownmcp:\/\/[^/?#]+)\/$/, "$1");

const destinationOf = (opened: string): Destination | undefined => {
  const entry = withoutWindowsSlash(opened);
  const url = URL.parse(entry);
  const location = url === null ? "" : `/${url.host}${url.pathname}${url.search}`;
  if (url === null || url.protocol !== "ownmcp:" || url.host === "" || entry !== `ownmcp:/${location}` || !readsBack(location)) return undefined;
  const resolved = Option.getOrUndefined(AppRoute.resolve(location));
  if (resolved === undefined || resolved.redirected || resolved.notFound) return undefined;
  const { route } = resolved;
  if (route._tag !== "Tool") return url.search === "" ? { location, tool: undefined } : undefined;
  const inputs = inputsOf(location);
  return inputs === undefined ? undefined : { location, tool: { integration: route.params.integration, name: route.params.name, inputs } };
};

export const toolOf = (entry: Entry) => (typeof entry === "string" ? destinationOf(entry)?.tool : undefined);

export const linkPath = (entry: Entry, listed: ListedTools): string | undefined => {
  if (typeof entry !== "string") return placePaths[entry.place];
  const destination = destinationOf(entry);
  return destination === undefined || (destination.tool !== undefined && !listed(destination.tool)) ? undefined : destination.location;
};
