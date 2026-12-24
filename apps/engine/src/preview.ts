import { Effect, Layer } from "effect";
import { productCommands, runEngine } from "./engine.ts";
import { productToolbox } from "./product.ts";
import { writeGrace } from "./session.ts";

export const previewNotice = "This is a preview of OwnMCP with a built-in recipe. It is no release.";

export const runPreview = ({ recipe, logo }: { readonly recipe: string; readonly logo: string }) => {
  const encoder = new TextEncoder();
  return runEngine(productToolbox, writeGrace, Layer.effectDiscard(Effect.logWarning(previewNotice)), productCommands, Effect.succeed([{ recipe: encoder.encode(recipe), logo: encoder.encode(logo) }]));
};
