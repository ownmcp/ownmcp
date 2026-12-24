import path from "node:path";
import { pathToFileURL } from "node:url";

const [app = ".", label = "after", folder = ".", scene = "sites"] = process.argv.slice(2);

const inApp = (file: string) => pathToFileURL(path.resolve(app, file)).href;

const { chromium } = await import(inApp("node_modules/@playwright/test/index.mjs"));
const { bundled } = await import(inApp("e2e/fixture.ts"));
const icons = await import(inApp("src/effect/ui/icons.ts"));

type IconData = { readonly nodes: ReadonlyArray<readonly [string, Readonly<Record<string, string>>]> };

const drawing = ({ nodes }: IconData) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${nodes.map(([tag, attrs]) => `<${tag} ${Object.entries(attrs).map(([key, value]) => `${key}="${value}"`).join(" ")}/>`).join("")}</svg>`;

const linkedin = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 8a6 6 0 0 1 6 6v7h-4v-7a2 2 0 0 0-2-2 2 2 0 0 0-2 2v7h-4v-7a6 6 0 0 1 6-6z"/><rect width="4" height="12" x="2" y="9"/><circle cx="4" cy="4" r="2"/></svg>';

const sites = [
  ["linkedin", "LinkedIn", linkedin],
  ["whatsapp", "WhatsApp", drawing(icons.MessageCircleIcon)],
  ["calendar", "Calendar", drawing(icons.CalendarIcon)],
  ["inbox", "Inbox", drawing(icons.InboxIcon)],
  ["folders", "Folders", drawing(icons.FolderIcon)],
  ["branches", "Branches", drawing(icons.GitBranchIcon)],
  ["globe", "Globe", drawing(icons.GlobeIcon)],
  ["maps", "Maps", drawing(icons.MapIcon)],
  ["cards", "Cards", drawing(icons.CreditCardIcon)],
  ["images", "Images", drawing(icons.ImageIcon)],
  ["videos", "Videos", drawing(icons.VideoIcon)],
  ["bookmarks", "Bookmarks", drawing(icons.BookmarkIcon)],
] as const;

const accounts = [
  ...sites.map(([integration, name]) => ({ selector: `${integration}-1`, label: `alex-morgan ${name}`, integration, state: "active" as const })),
  { selector: "whatsapp-2", label: "alex-morgan WhatsApp 2", integration: "whatsapp", state: "paused" as const },
];

const grantOf = (profile: string, selectors: ReadonlyArray<string>) => ({
  principal: { entry: "stdio" as const, profile },
  selection: { kind: "namedAccounts" as const },
  newTools: "level" as const,
  known: [],
  entries: selectors.map((account) => ({ kind: "account" as const, account, integration: account.replace(/-\d$/, ""), level: "read" as const, exceptions: [] })),
});

const now = Date.now();
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

const byHand = scene === "by-hand";

const profiles = byHand ? [
  { id: "claude-code", label: "claude-code", usedAt: ago(2), desktopControl: false },
  { id: "default", label: "claude-code", usedAt: ago(45), desktopControl: false },
] : [
  { id: "claude-code", label: "claude-code", usedAt: ago(2), desktopControl: false },
  { id: "claude-desktop", label: "claude-ai", usedAt: ago(180), desktopControl: false },
  { id: "codex-cli", desktopControl: false },
];

const grants = {
  "claude-code": grantOf("claude-code", sites.map(([integration]) => `${integration}-1`)),
  "claude-desktop": grantOf("claude-desktop", ["linkedin-1", "whatsapp-2", "calendar-1"]),
  "codex-cli": grantOf("codex-cli", []),
  default: grantOf("default", ["linkedin-1", "calendar-1"]),
};

const ipc = await bundled(new URL(inApp("e2e/ipc.ts")));
const browser = await chromium.launch();

const views = [[1120, "light"], [1120, "dark"], [600, "light"]] as const;

for (const [width, colorScheme] of byHand ? views.slice(0, 2) : views) {
  const page = await browser.newPage({ viewport: { width, height: 480 }, colorScheme, deviceScaleFactor: 2 });
  await page.addInitScript({ content: ipc });
  await page.goto("http://localhost:4173/assistants");
  await page.evaluate(
    ({ profiles, grants, accounts, integrations }) => {
      const shell = window.ownmcpShell;
      Object.assign(shell, { profiles, grants, access: { ...shell.access, accounts, integrations }, answering: true });
      shell.phase({ phase: "running", since: Date.now(), episode: 1, version: "0.1.0" });
    },
    { profiles, grants, accounts, integrations: Object.fromEntries(sites.map(([slug, label, logo]) => [slug, { label, logo, actions: [] }])) },
  );
  await page.getByText("Used 2 minutes ago", { exact: true }).first().waitFor();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${folder}/${label}${byHand ? "-by-hand" : ""}-${width}-${colorScheme}.png` });
  if (scene === "tooltip") {
    await page.getByRole("link", { name: "WhatsApp, paused" }).hover();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${folder}/${label}-tooltip-${width}-${colorScheme}.png` });
    await page.mouse.move(0, 0);
    await page.goto("http://localhost:4173/assistants");
  }
  await page.close();
}

await browser.close();
