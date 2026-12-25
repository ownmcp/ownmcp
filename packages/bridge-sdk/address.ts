const documentSchemes = new Set(["about", "blob", "data", "file", "javascript"]);

const webSchemes = new Set(["ftp", "http", "https", "ws", "wss"]);

const schemeOf = (value: string) => (URL.canParse(value) ? new URL(value).protocol.slice(0, -1) : undefined);

export const isAppScheme = (value: string) => /^[a-z][a-z0-9+.-]*$/u.test(value) && !documentSchemes.has(value) && !webSchemes.has(value);

export const isWebAddress = (value: string) => ["http", "https"].includes(schemeOf(value) ?? "");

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

export const isInSite = (url: URL, site: string) => {
  const { origin, pathname } = new URL(site);
  return url.origin === origin && (pathname === "/" || url.pathname === pathname || url.pathname.startsWith(`${pathname}/`));
};
