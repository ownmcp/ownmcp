import { AppScheme } from "@ownmcp.dev/bridge-sdk/capabilities";
import { Data, Option, Redacted, Schema } from "effect";

export type SignInPage = { readonly site: string; readonly address: string; readonly scheme: string };

export type Place = "elsewhere" | "unreadable" | "launch" | "signIn" | "secondFactor" | "factorSetup" | "school";

export type Lead = { readonly to: "launch" | "signInPage" | "web" | "nowhere" } | { readonly to: "app"; readonly address: Redacted.Redacted<string> };

export class Paused extends Data.Class<{
  readonly id: string;
  readonly method: string;
  readonly type: string;
  readonly workerScript: boolean;
  readonly follows: boolean;
  readonly status: number | undefined;
  readonly broke: string | undefined;
  readonly at: Place;
  readonly leads: Lead | undefined;
}> {}

export class Unread extends Data.Class<{ readonly id: string; readonly type: string | undefined }> {}

export const pausedMethod = "Fetch.requestPaused";

const Identified = Schema.Struct({ requestId: Schema.String, resourceType: Schema.optionalKey(Schema.Unknown) });

const Held = Schema.Struct({
  requestId: Schema.String,
  request: Schema.Struct({ url: Schema.String, method: Schema.String, headers: Schema.Record(Schema.String, Schema.String) }),
  resourceType: Schema.String,
  redirectedRequestId: Schema.optionalKey(Schema.String),
  responseErrorReason: Schema.optionalKey(Schema.String),
  responseStatusCode: Schema.optionalKey(Schema.Number),
  responseHeaders: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String }))),
});

const identified = Schema.decodeUnknownOption(Identified);

const held = Schema.decodeUnknownOption(Held);

const isAppScheme = Schema.is(AppScheme);

const redirects = new Set<number | undefined>([301, 302, 303, 307, 308]);

const signInFolders = /^\/(?:login|auth)\/[\w./-]*$/u;

const isWeb = (url: URL) => url.protocol === "https:" || url.protocol === "http:";

const hostOf = (url: URL) => `${url.hostname.replace(/\.$/u, "")}:${url.port}`;

export const opensAtSite = ({ site, address }: SignInPage) => hostOf(new URL(address)) === hostOf(new URL(site));

const comparing = ({ site, address, scheme }: SignInPage) => {
  const school = new URL(site);
  const launch = new URL(address);
  const base = school.pathname.replace(/\/$/u, "");
  const isSchool = (url: URL) => isWeb(url) && hostOf(url) === hostOf(school);
  const isLaunch = (url: URL) => url.pathname === launch.pathname && url.searchParams.get("passport") === launch.searchParams.get("passport");

  const placeOf = (url: URL): Place => {
    if (!isSchool(url)) return "elsewhere";
    if (isLaunch(url)) return "launch";
    if (url.pathname === `${base}/admin/tool/mfa/auth.php`) return "secondFactor";
    if (url.pathname === `${base}/admin/tool/mfa/action.php`) return "factorSetup";
    const plain = url.pathname.startsWith(`${base}/`) && !/%|\/\//u.test(url.pathname);
    return plain && signInFolders.test(url.pathname.slice(base.length)) ? "signIn" : "school";
  };

  const leadOf = (location: string, asked: URL): Lead => {
    const url = URL.parse(location, asked.href);
    if (url === null) return { to: "nowhere" };
    if (isWeb(url)) return { to: !isSchool(url) ? "web" : isLaunch(url) ? "launch" : url.pathname === `${base}/login/index.php` ? "signInPage" : "web" };
    const named = url.protocol.slice(0, -1);
    return isAppScheme(named) && (scheme === "site" || scheme === named) ? { to: "app", address: Redacted.make(location) } : { to: "nowhere" };
  };

  return { placeOf, leadOf };
};

export const pausedReader = (page: SignInPage | undefined) => {
  const compared = page === undefined ? undefined : comparing(page);
  const read = ({ requestId: id, request, resourceType: type, responseHeaders = [], responseStatusCode: status, ...rest }: typeof Held.Type) => {
    const asked = URL.parse(request.url);
    const location = redirects.has(status) ? responseHeaders.find(({ name }) => name.toLowerCase() === "location")?.value : undefined;
    return new Paused({
      id,
      method: request.method,
      type,
      workerScript: Object.entries(request.headers).some(([name, value]) => name.toLowerCase() === "service-worker" && value === "script"),
      follows: rest.redirectedRequestId !== undefined,
      status,
      broke: rest.responseErrorReason,
      at: asked === null ? "unreadable" : (compared?.placeOf(asked) ?? "elsewhere"),
      leads: asked === null || location === undefined ? undefined : compared?.leadOf(location, asked),
    });
  };
  return (params: unknown): Paused | Unread | undefined => Option.getOrUndefined(Option.orElse(Option.map(held(params), read), () => Option.map(identified(params), ({ requestId: id, resourceType: type }) => new Unread({ id, type: typeof type === "string" ? type : undefined }))));
};

const withDot = (host: string) => host.replace(/(?::\d+)?$/u, (port) => `.${port}`);

export const patternsOf = ({ site }: SignInPage) => {
  const { host } = new URL(site);
  return ["https", "http"].flatMap((protocol) => [host, withDot(host)].flatMap((name) => [`${protocol}://${name}/*`, `${protocol}://*@${name}/*`])).map((urlPattern) => ({ urlPattern, requestStage: "Response" as const }));
};
