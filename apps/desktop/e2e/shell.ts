import type { Page } from "@playwright/test";

declare global {
  interface Window {
    readonly __OWNMCP_GATE__: {
      readonly signedOut: (count: number) => void;
      readonly run: (name: string) => Promise<Readonly<Record<string, unknown>>>;
    };
  }
}

export const signOut = (page: Page, count: number) => page.evaluate((next) => window.__OWNMCP_GATE__.signedOut(next), count);

export const closing = (page: Page) => page.evaluate(() => window.__OWNMCP_GATE__.run("closing"));
