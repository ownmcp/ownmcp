<script lang="ts">
  import { onMount } from "svelte";
  import { Effect, Fiber, Stream } from "effect";
  import { catalog, type CatalogError } from "@ownmcp/contracts/errors";
  import { Label } from "$lib/components/ui/label/index.js";
  import { Switch } from "$lib/components/ui/switch/index.js";
  import { readings } from "$lib/setting.ts";
  import { engine, enginePhases } from "$lib/shell.ts";

  let autostart = $state<boolean | undefined>(undefined);
  let version = $state<string | undefined>(undefined);
  let failure = $state<string | undefined>(undefined);
  let pending = $state(false);

  const summary = (error: CatalogError) => catalog[error._tag].summary;

  const run = <A,>(call: Effect.Effect<A, CatalogError, never>) =>
    Effect.runPromise(
      Effect.match(call, {
        onFailure: (error): A | undefined => {
          failure = summary(error);
          return undefined;
        },
        onSuccess: (value): A | undefined => {
          failure = undefined;
          return value;
        },
      }),
    );

  const read = Effect.scoped(
    Effect.flatMap(engine, (client) =>
      Effect.all({ setting: client["settings show"]({}), status: client["status show"]({}) }).pipe(
        Effect.map(({ setting, status }) => ({ autostart: setting.autostart, version: status.version })),
      ),
    ),
  );

  onMount(() => {
    const watching = Effect.runFork(
      Stream.runForEach(readings(enginePhases, read), (reading) =>
        Effect.sync(() => {
          if ("failure" in reading) {
            failure = reading.failure;
            return;
          }
          autostart = reading.answer.autostart;
          version = reading.answer.version;
          failure = undefined;
        }),
      ),
    );
    return () => void Effect.runFork(Fiber.interrupt(watching));
  });

  const change = async (wanted: boolean) => {
    pending = true;
    const answer = await run(Effect.scoped(Effect.flatMap(engine, (client) => client["settings set"]({ autostart: wanted }))));
    if (answer !== undefined) autostart = answer.autostart;
    pending = false;
  };
</script>

<h1 class="text-2xl font-semibold">Settings</h1>
<div class="flex max-w-md items-center justify-between gap-4">
  <Label for="autostart">Start at login</Label>
  <Switch id="autostart" checked={autostart ?? false} disabled={autostart === undefined || pending} onCheckedChange={change} />
</div>
{#if version !== undefined}
  <p class="text-muted-foreground text-sm">Engine {version}</p>
{/if}
{#if failure !== undefined}
  <p role="alert" class="text-destructive text-sm">{failure}</p>
{/if}
