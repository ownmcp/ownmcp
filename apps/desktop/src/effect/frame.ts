import { Effect } from "effect";

export const frame = Effect.promise(() => new Promise((done) => requestAnimationFrame(done)));
