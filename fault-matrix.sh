set -u
plant() {
  label=$1; file=$2; shift 2
  printf '%s\n' "$@" > "$file"
  out=$(bun run typecheck 2>&1); code=$?
  rm "$file"
  echo "$label exit=$code $(echo "$out" | grep -oE "^[^(]+\([0-9]+,[0-9]+\): error TS[0-9]+|effect\([a-zA-Z]+\)" | sort -u | tr '\n' ' ')"
}
out=$(bun run typecheck 2>&1); echo "clean exit=$? diagnostics=$(echo "$out" | grep -c ' TS[0-9]')"
plant engine apps/engine/src/planted.ts 'export const planted: number = "x";'
plant portable packages/core/planted.ts 'export const planted: number = "x";'
plant tooling scripts/planted.ts 'export const planted: number = "x";'
plant dropped apps/engine/src/planted.ts 'import { Effect } from "effect";' 'export const planted = () => { Effect.log("dropped"); };'
plant service apps/engine/src/planted.ts 'import { Context, Effect } from "effect";' 'class Missing extends Context.Service<Missing, { readonly n: number }>()("Missing") {}' 'export const planted: Effect.Effect<number> = Missing.use((m) => Effect.succeed(m.n));'
plant layer apps/engine/src/planted.ts 'import { Context, Effect, Layer } from "effect";' 'class A extends Context.Service<A, { readonly n: number }>()("A") {}' 'class B extends Context.Service<B, { readonly n: number }>()("B") {}' 'const a = Layer.succeed(A, { n: 1 });' 'const b = Layer.effect(B, Effect.map(A.asEffect(), (x) => ({ n: x.n })));' 'export const planted = Layer.mergeAll(a, b);'
git status --short
