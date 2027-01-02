import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Effect } from "effect";

export interface Place {
  readonly x: number;
  readonly y: number;
}

export interface Box {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface Path {
  readonly steps: ReadonlyArray<Place & { readonly at: number }>;
  readonly rest: number;
  readonly hold: number;
}

export interface Press {
  readonly from?: Place;
  readonly target: Box;
  readonly view: Pick<Box, "width" | "height">;
  readonly within: number;
}

export type PathFailure = CatalogError | { readonly _tag: "StorageFull" } | { readonly _tag: "SqlError" };

export type PathFor = (press: Press) => Effect.Effect<Path, PathFailure>;

export const middleOf = ({ left, top, width, height }: Box): Place => ({ x: Math.round(left + width / 2), y: Math.round(top + height / 2) });

export const straightTo: PathFor = ({ target }) => Effect.succeed({ steps: [{ ...middleOf(target), at: 0 }], rest: 0, hold: 0 });
