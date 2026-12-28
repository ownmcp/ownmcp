import { Effect } from "effect";
import type { SecureRandom } from "effect/crypto";

export type Random = SecureRandom.SecureRandom["Service"];

const drawn = (random: Random, bytes: number) => Effect.map(random.randomBytes(bytes), (value) => Buffer.from(value).toString("base64url"));

export const secretFrom = (random: Random) => drawn(random, 32);

export const clientIdFrom = (random: Random, isHeld: (clientId: string) => boolean): Effect.Effect<string> => Effect.flatMap(drawn(random, 16), (id) => (/^[A-Za-z0-9]/.test(id) && !isHeld(id) ? Effect.succeed(id) : clientIdFrom(random, isHeld)));
