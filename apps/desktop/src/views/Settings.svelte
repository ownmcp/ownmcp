<script lang="ts">
  import { onMount } from "svelte";
  import { Effect, Fiber, Stream } from "effect";
  import { catalog, type CatalogError } from "@ownmcp/contracts/errors";
  import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
  import { Button } from "$lib/components/ui/button/index.js";
  import { Label } from "$lib/components/ui/label/index.js";
  import { Switch } from "$lib/components/ui/switch/index.js";
  import { mac } from "$lib/platform.ts";
  import { readings } from "$lib/setting.ts";
  import { answered, observed, recoveryRow, type Restart } from "$lib/recovery.ts";
  import { engine, enginePhases, engineStates, restartEngine, type EngineState } from "$lib/shell.ts";

  let autostart = $state<boolean | undefined>(undefined);
  let version = $state<string | undefined>(undefined);
  let failure = $state<string | undefined>(undefined);
  let pending = $state(false);
  let current = $state<EngineState | undefined>(undefined);
  let restart = $state<Restart>({});
  const row = $derived(current === undefined ? undefined : recoveryRow(current, restart));
  const waits = mac ? "OwnMCP starts with your Mac and waits in the menu bar" : "OwnMCP starts when you sign in and waits in the system tray";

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
    const following = Effect.runFork(
      Stream.runForEach(engineStates, (next) =>
        Effect.sync(() => {
          current = next;
          restart = observed(restart, next);
        }),
      ),
    );
    return () => {
      void Effect.runFork(Fiber.interrupt(watching));
      void Effect.runFork(Fiber.interrupt(following));
    };
  });

  const restartNow = async (episode: number) => {
    restart = { pending: episode };
    const accepted = await restartEngine(episode).then(
      () => true,
      () => false,
    );
    restart = answered(restart, episode, accepted);
  };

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
      <Switch id="autostart" checked={autostart ?? false} disabled={autostart === undefined || pending || current?.phase !== "running"} onCheckedChange={change} />
    </div>
    {#if row !== undefined && current !== undefined}
      {@const episode = current.episode}
      <div class="flex h-14 items-center gap-3 px-4">
        <div class="flex min-w-0 grow flex-col">
          <p class="truncate text-sm leading-5 font-medium">{row.title}</p>
          <p class="text-muted-foreground truncate text-xs leading-4">{row.sentence}</p>
        </div>
        <Button data-test="restart-engine" class="h-7 gap-1.5 rounded-lg px-2.5" disabled={row.action !== "ready"} onclick={() => restartNow(episode)}>
          <RotateCwIcon />
          Restart engine
        </Button>
      </div>
    {:else if version !== undefined}
      <div class="flex h-14 items-center gap-3 px-4">
        <p class="truncate text-sm leading-5 font-medium">OwnMCP {version}</p>
      </div>
    {/if}
  </div>
</section>
{#if row?.failed}
  <p role="alert" class="text-destructive text-sm">OwnMCP could not restart the engine. Try again.</p>
{/if}
{#if failure !== undefined}
  <p role="alert" class="text-destructive text-sm">{failure}</p>
{/if}
