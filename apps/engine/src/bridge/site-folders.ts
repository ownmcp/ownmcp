import type { SiteAddress } from "@ownmcp.dev/bridge-sdk/capabilities";

const foldersAsked = 3;

const isPage = (segment: string) => /\.php$/iu.test(segment);

const webAddressOf = (text: string) => {
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(text);
  if (!hasScheme && !/^[^/?#:]*[^/?#:.]\.[^/?#:.]/u.test(text)) return undefined;
  const url = URL.parse(hasScheme ? text : `https://${text}`);
  return url !== null && ["http:", "https:"].includes(url.protocol) && url.username === "" && url.password === "" ? url : undefined;
};

export const sitesOf = (text: string): ReadonlyArray<SiteAddress> => {
  const url = webAddressOf(text.trim());
  if (url === undefined) return [];
  const segments = url.pathname.split("/").filter((segment) => segment !== "");
  const page = segments.findIndex(isPage);
  const folders = page === -1 ? segments : segments.slice(0, page);
  return Array.from({ length: Math.min(folders.length + 1, foldersAsked) }, (_, above) => [url.origin, ...folders.slice(0, folders.length - above)].join("/"));
};
