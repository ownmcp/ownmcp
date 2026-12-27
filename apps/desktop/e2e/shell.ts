import type { Page } from "@playwright/test";

declare global {
  interface Window {
    readonly __OWNMCP_GATE__: {
      readonly run: (name: string) => Promise<Readonly<Record<string, unknown>>>;
    };
  }
}

export const closing = (page: Page) => page.evaluate(() => window.__OWNMCP_GATE__.run("closing"));
