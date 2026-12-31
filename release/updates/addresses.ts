export const repository = "ownmcp/ownmcp";
export const address = "https://ownmcp.dev/updates/";

const [owner = "", project = ""] = repository.split("/");

export const pages = `https://${owner}.github.io/${project}/`;
export const publisher = ".github/workflows/publish.yml";
export const manifestName = "ownmcp-release-manifest.json";
export const downloads = `https://github.com/${repository}/releases/download/`;
export const packageUrl = (version: string, file: string) => `${downloads}v${version}/${file}`;

export const redirects = [
  { from: "/updates/targets/:digest/stable/:system/:arch/:kind/:version/:file", to: `${downloads}v:version/:file` },
  { from: "/updates/targets/:digest/:file", to: `${pages}targets/:digest/:file` },
  { from: "/updates/metadata/*", to: `${pages}metadata/:splat` },
  { from: "/updates/stable.json", to: `${pages}stable.json` },
] as const;

if (import.meta.main) for (const { from, to } of redirects) console.log(`${from} ${to} 302`);
