import type { Page } from "@playwright/test";

export const painted = async (page: Page, picture: Buffer) => {
  const empty = await page.evaluate(async (data) => {
    const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    const context = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
    context.drawImage(image, 0, 0);
    const pixels = new Uint32Array(context.getImageData(0, 0, image.width, image.height).data.buffer);
    return pixels.every((pixel) => pixel === pixels[0]);
  }, picture.toString("base64"));
  if (empty) throw new Error("The picture is empty: every pixel has the same color.");
  return picture;
};
