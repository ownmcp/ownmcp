export const sections = { assistants: "Assistants", activity: "Activity", settings: "Settings" } as const;

export type Section = keyof typeof sections;

export type Inputs = ReadonlyArray<readonly [string, string]>;

export type Destination =
  | { readonly view: "section"; readonly section: Section }
  | { readonly view: "assistant"; readonly id: string }
  | { readonly view: "integration"; readonly id: string }
  | { readonly view: "tool"; readonly integration: string; readonly name: string; readonly inputs: Inputs };

const isSection = (value: string): value is Section => Object.hasOwn(sections, value);

const routes: ReadonlyArray<{ readonly pattern: RegExp; readonly destination: (parts: readonly string[], query: URLSearchParams) => Destination | undefined }> = [
  { pattern: /^\/$/, destination: () => ({ view: "section", section: "activity" }) },
  { pattern: /^\/([^/]+)$/, destination: ([section = ""]) => (isSection(section) ? { view: "section", section } : undefined) },
  { pattern: /^\/assistant\/([^/]+)$/, destination: ([id = ""]) => ({ view: "assistant", id }) },
  { pattern: /^\/integration\/([^/]+)$/, destination: ([id = ""]) => ({ view: "integration", id }) },
  { pattern: /^\/tool\/([^/]+)\/([^/]+)$/, destination: ([integration = "", name = ""], query) => ({ view: "tool", integration, name, inputs: [...query.entries()] }) },
];

const decoded = (part: string) => {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
};

const activity: Destination = { view: "section", section: "activity" };

export const destinationOf = (location: string): Destination => {
  const url = URL.parse(location, "http://ownmcp.invalid");
  if (url === null) return activity;
  for (const { pattern, destination } of routes) {
    const parts = pattern.exec(url.pathname)?.slice(1).map(decoded);
    if (parts === undefined || parts.some((part) => part === undefined || part === "")) continue;
    const found = destination(parts.filter((part) => part !== undefined), url.searchParams);
    if (found !== undefined) return found;
  }
  return activity;
};

export const sectionPath = (section: Section) => `/${section}`;

export const pathOf = (destination: Destination) => {
  switch (destination.view) {
    case "section":
      return sectionPath(destination.section);
    case "assistant":
      return `/assistant/${encodeURIComponent(destination.id)}`;
    case "integration":
      return `/integration/${encodeURIComponent(destination.id)}`;
    case "tool": {
      const query = new URLSearchParams(destination.inputs.map(([key, value]) => [key, value])).toString();
      return `/tool/${encodeURIComponent(destination.integration)}/${encodeURIComponent(destination.name)}${query === "" ? "" : `?${query}`}`;
    }
  }
};

export type InstalledTools = (integration: string, name: string) => boolean;

export const noInstalledTools: InstalledTools = () => false;

export const linkPath = (link: string, installed: InstalledTools) => {
  const url = URL.parse(link);
  if (url === null || url.protocol !== "ownmcp:" || url.host === "") return undefined;
  const destination = destinationOf(`/${url.host}${url.pathname}${url.search}`);
  if (destination.view === "section") return undefined;
  if (destination.view === "tool" && !installed(destination.integration, destination.name)) return undefined;
  return pathOf(destination);
};
