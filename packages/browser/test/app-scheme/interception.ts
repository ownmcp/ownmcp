export type Way = {
  readonly fetches: boolean;
  readonly stage: "Request" | "Response";
  readonly types: "documents" | "all";
  readonly pattern: "host" | "launchAddress";
  readonly reach: "browser" | "everySession" | "browserSession" | "firstPage";
  readonly decides: boolean;
  readonly pageRules: boolean;
  readonly bypassesServiceWorkers: boolean;
  readonly refusesWorkers: boolean;
  readonly preloads: boolean;
};

export const wayOne: Way = {
  fetches: true,
  stage: "Response",
  types: "all",
  pattern: "host",
  reach: "browser",
  decides: true,
  pageRules: true,
  bypassesServiceWorkers: false,
  refusesWorkers: true,
  preloads: false,
};

export const pageByPage: Way = { ...wayOne, types: "documents", reach: "everySession", bypassesServiceWorkers: true, refusesWorkers: false };

export const withoutInterception: Way = { ...wayOne, fetches: false, refusesWorkers: false };

export type Attempt = {
  readonly site: string;
  readonly siteHttp: string;
  readonly launchPath: string;
  readonly secondFactorPath: string;
  readonly passport: string;
};

export type Answer = {
  readonly asked: string;
  readonly document: boolean;
  readonly workerScript: boolean;
  readonly status: number | undefined;
  readonly location: string | undefined;
  readonly redirected: boolean;
};

export type Decision =
  | { readonly act: "goesOn"; readonly why: "otherHost" | "noAnswer" | "noDocument" | "redirect" | "signedIn" | "secondFactor" | "signInPage" | "noPageRules" }
  | { readonly act: "takes"; readonly why: "appScheme"; readonly address: string }
  | { readonly act: "fails"; readonly why: "location" | "place" | "time" | "worker" }
  | { readonly act: "stays"; readonly why: "place" | "time" };

const redirects = new Set([301, 302, 303, 307, 308]);

const web = new Set(["http:", "https:"]);

const neverAnApp = new Set(["javascript:", "data:", "file:", "blob:", "about:"]);

const signInFolder = /^\/(?:login|auth)\/[A-Za-z0-9._/-]*$/;

const hostOf = (url: URL) => `${url.protocol}//${url.hostname.replace(/\.$/, "")}:${url.port}`;

const basePath = (site: string) => new URL(site).pathname.replace(/\/$/, "");

const isSignInPage = (base: string, path: string) => path.startsWith(`${base}/`) && signInFolder.test(path.slice(base.length)) && !path.includes("//");

const isLaunch = (attempt: Attempt, to: URL) => to.origin === new URL(attempt.site).origin && to.pathname === `${basePath(attempt.site)}${attempt.launchPath}` && to.searchParams.get("passport") === attempt.passport;

const located = (attempt: Attempt, asked: URL, location: string): Decision => {
  if (!URL.canParse(location, asked.href)) return { act: "fails", why: "location" };
  const to = new URL(location, asked.href);
  if (web.has(to.protocol)) return { act: "goesOn", why: isLaunch(attempt, to) ? "signedIn" : "redirect" };
  return neverAnApp.has(to.protocol) ? { act: "fails", why: "location" } : { act: "takes", why: "appScheme", address: location };
};

export const decide = (attempt: Attempt, signedIn: boolean, pageRules: boolean, answer: Answer): Decision => {
  if (!URL.canParse(answer.asked)) return { act: "fails", why: "location" };
  const asked = new URL(answer.asked);
  if (![attempt.site, attempt.siteHttp].some((site) => hostOf(new URL(site)) === hostOf(asked))) return { act: "goesOn", why: "otherHost" };
  if (answer.workerScript) return { act: "fails", why: "worker" };
  if (answer.status === undefined) return { act: "goesOn", why: "noAnswer" };
  if (answer.location !== undefined && redirects.has(answer.status)) return located(attempt, asked, answer.location);
  if (!answer.document) return { act: "goesOn", why: "noDocument" };
  const base = basePath(attempt.site);
  if (!pageRules) return { act: "goesOn", why: "noPageRules" };
  if (asked.pathname === `${base}${attempt.secondFactorPath}`) return { act: "goesOn", why: "secondFactor" };
  if (!signedIn && isSignInPage(base, asked.pathname)) return { act: "goesOn", why: "signInPage" };
  return { act: answer.redirected ? "fails" : "stays", why: signedIn ? "time" : "place" };
};

const withDot = (host: string) => host.replace(/(:\d+)?$/, (port) => `.${port}`);

export const patternsOf = (attempt: Attempt, { pattern, stage, types }: Way) => {
  const addresses =
    pattern === "launchAddress"
      ? [`${attempt.site}${attempt.launchPath}*`]
      : [attempt.site, attempt.siteHttp].flatMap((site) => {
          const { protocol, host } = new URL(site);
          return [host, withDot(host)].flatMap((name) => [`${protocol}//${name}/*`, `${protocol}//*@${name}/*`]);
        });
  return addresses.map((urlPattern) => ({ urlPattern, requestStage: stage, ...(types === "documents" ? { resourceType: "Document" } : {}) }));
};
