const documentSchemes = new Set(["about", "blob", "data", "file", "javascript"]);

const webSchemes = new Set(["ftp", "http", "https", "ws", "wss"]);

const decidedBySite = "site";

const schemeOf = (value: string) => (URL.canParse(value) ? new URL(value).protocol.slice(0, -1) : undefined);

export const networkAddress = (value: string) => {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  return ["http:", "https:", "ws:", "wss:"].includes(url.protocol) && url.username === "" && url.password === "" ? url : undefined;
};

export const isAppScheme = (value: string) => /^[a-z][a-z0-9+.-]*$/u.test(value) && value !== decidedBySite && !documentSchemes.has(value) && !webSchemes.has(value);

export const isWebAddress = (value: string) => ["http:", "https:"].includes(networkAddress(value)?.protocol ?? "");

export const isLink = (value: string) => isWebAddress(value) || isAppScheme(schemeOf(value) ?? "");

export const isOrigin = (value: string) => ["https", "wss"].includes(schemeOf(value) ?? "") && new URL(value).origin === value && !value.includes("*");

export const isSite = (value: string) => {
  if (!isWebAddress(value)) return false;
  const { origin, pathname } = new URL(value);
  return value === `${origin}${pathname === "/" ? "" : pathname}` && !value.endsWith("/");
};

export const isHostFamily = (value: string) => /^(?:https|wss):\/\/\*(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+\.[a-z](?:[a-z0-9-]*[a-z0-9])?$/u.test(value);

export const isInFamily = (url: URL, family: string) => {
  const [scheme, name] = family.split("//*");
  return url.protocol === scheme && url.port === "" && name !== undefined && url.hostname.endsWith(name);
};

const climbs = (path: string, rounds = 3): boolean => {
  const decoded = path.replaceAll(/%[0-7][0-9a-f]/giu, (code) => String.fromCodePoint(Number.parseInt(code.slice(1), 16)));
  if (decoded !== path) return rounds === 0 || climbs(decoded, rounds - 1);
  return /\p{Cc}/u.test(path) || path.split(/[/\\]/u).some((segment) => /^\.\.(?:[;?#]|$)/u.test(segment));
};

const isInSite = (url: URL, site: string) => {
  const { origin, pathname } = new URL(site);
  return url.origin === origin && (pathname === "/" || (!climbs(url.pathname) && (url.pathname === pathname || url.pathname.startsWith(`${pathname}/`))));
};

export const isAtPlace = (url: URL, place: string, site: string | undefined) => (place === "site" ? site !== undefined && isInSite(url, site) : url.origin === place);
