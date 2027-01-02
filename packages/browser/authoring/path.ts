import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Effect } from "effect";
import type { Box, Path, Place, Press } from "../pointer/path.ts";

export type PathFailure = CatalogError | { readonly _tag: "StorageFull" } | { readonly _tag: "SqlError" };

export type PathFor = (press: Press) => Effect.Effect<Path, PathFailure>;

export const middleOf = ({ left, top, width, height }: Box): Place => ({ x: Math.round(left + width / 2), y: Math.round(top + height / 2) });

export const pixelAt = ({ x, y }: Place): Box => ({ left: x - 0.5, top: y - 0.5, width: 1, height: 1 });

export const straightTo: PathFor = ({ target }) => Effect.succeed({ steps: [{ ...middleOf(target), at: 0 }], rest: 0, hold: 0 });
