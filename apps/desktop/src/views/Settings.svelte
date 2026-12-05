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
  const waits = navigator.userAgent.includes("Mac") ? "OwnMCP starts with your Mac and waits in the menu bar" : "OwnMCP starts when you sign in and waits in the system tray";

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
<section class="flex flex-col gap-2">
  <h2 class="text-muted-foreground text-xs leading-4 font-medium">This device</h2>
  <div class="bg-background divide-border flex flex-col divide-y overflow-hidden rounded-[10px] border">
    <div class="flex h-14 items-center gap-3 px-4">
      <div class="flex min-w-0 grow flex-col">
        <Label for="autostart" class="truncate text-sm leading-5 font-medium">Open at login</Label>
        <p class="text-muted-foreground truncate text-xs leading-4">{waits}</p>
      </div>
      <Switch id="autostart" checked={autostart ?? false} disabled={autostart === undefined || pending} onCheckedChange={change} />
    </div>
    {#if version !== undefined}
      <div class="flex h-14 items-center gap-3 px-4">
        <p class="truncate text-sm leading-5 font-medium">OwnMCP {version}</p>
      </div>
    {/if}
  </div>
</section>
{#if failure !== undefined}
  <p role="alert" class="text-destructive text-sm">{failure}</p>
{/if}
