import { expect, test } from "@playwright/test";
import { endpoint } from "../../../packages/views/endpoint.ts";
import { buildView } from "../../../packages/views/view.ts";

test.use({ colorScheme: "light" });

test("a recipe view in an assistant that sends only a dark background has readable text on a light device", async ({ page }) => {
  const { html } = buildView({ recipe: "fixture", template: "<p>Saturday hike</p>", css: "", bindings: {} }, endpoint);
  await page.setContent('<iframe sandbox="allow-scripts"></iframe>');
  await page.evaluate((view) => {
    const frame = document.querySelector("iframe");
    if (frame === null) throw new Error("The page has no frame.");
    window.addEventListener("message", ({ source, data }) => {
      if (source !== frame.contentWindow || data.method !== "ui/initialize") return;
      const hostContext = { styles: { variables: { "--color-background-primary": "rgb(28, 30, 33)" } } };
      frame.contentWindow?.postMessage({ jsonrpc: "2.0", id: data.id, result: { protocolVersion: "2026-01-26", hostContext } }, "*");
    });
    frame.srcdoc = view;
  }, html);
  const body = page.frameLocator("iframe").locator("body");
  await expect(body).toHaveCSS("background-color", "rgb(28, 30, 33)");
  const contrast = await body.evaluate((shown) => {
    const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    if (canvas === null) throw new Error("The browser draws no canvas.");
    const luminance = (color: string) => {
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      const [red = 0, green = 0, blue = 0] = [...canvas.getImageData(0, 0, 1, 1).data].map((part) => part / 255).map((part) => (part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4));
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    };
    const { color, backgroundColor } = getComputedStyle(shown);
    const [darker = 0, lighter = 0] = [luminance(color), luminance(backgroundColor)].sort((one, other) => one - other);
    return (lighter + 0.05) / (darker + 0.05);
  });
  expect(contrast).toBeGreaterThanOrEqual(4.5);
});
