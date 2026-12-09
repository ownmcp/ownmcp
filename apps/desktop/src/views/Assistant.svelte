<script lang="ts">
  import { onMount } from "svelte";
  import { DateTime, Effect, Fiber, Stream } from "effect";
  import type { CatalogError } from "@ownmcp/contracts/errors";
  import type { ClientProfile } from "@ownmcp/actions/registry";
  import BotIcon from "@lucide/svelte/icons/bot";
  import { Switch } from "$lib/components/ui/switch/index.js";
  import { inOrder, rereads } from "$lib/current.ts";
  import { engine, enginePhases } from "$lib/shell.ts";
  import { usedAgo } from "$lib/used.ts";

  let { id, label = $bindable() }: { id: string; label?: string | undefined } = $props();

  let profile = $state<ClientProfile | undefined>(undefined);
  let failure = $state<string | undefined>(undefined);
  let pending = $state(false);
  let now = $state(new Date());

  $effect(() => {
    label = profile === undefined ? undefined : (profile.label ?? profile.id);
  });

  const read = Effect.scoped(
    Effect.flatMap(engine, (client) =>
      Effect.flatMap(client["client list"]({}), ({ profiles }) => {
        const found = profiles.find((held) => held.id === id);
        return found === undefined ? Effect.fail<CatalogError>({ _tag: "InputInvalid", details: [{ origin: "core", text: "No client profile has this name on this device." }, { origin: "caller", text: id }] }) : Effect.succeed(found);
      }),
    ),
  );

  const settle = inOrder<ClientProfile>((reading) => {
    now = new Date();
    if ("failure" in reading) failure = reading.failure;
    else {
      profile = reading.answer;
      failure = undefined;
    }
  });

  onMount(() => {
    const watching = Effect.runFork(Stream.runForEach(rereads(enginePhases), () => settle(read)));
    return () => void Effect.runFork(Fiber.interrupt(watching));
  });

  const change = async (desktopControl: boolean) => {
    pending = true;
    await Effect.runPromise(settle(Effect.scoped(Effect.flatMap(engine, (client) => client["client group"]({ id, desktopControl })))));
    pending = false;
  };
</script>

{#if profile !== undefined}
  {@const name = profile.label ?? profile.id}
  <div class="flex items-center gap-3">
    <span class="bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg"><BotIcon class="size-5" /></span>
    <div class="flex min-w-0 grow flex-col">
      <p class="truncate text-sm leading-5 font-medium">{name}</p>
      <p class="text-muted-foreground truncate text-sm leading-5">On this device, {usedAgo(profile.usedAt === undefined ? undefined : DateTime.toDateUtc(profile.usedAt), now).toLowerCase()}</p>
    </div>
  </div>
  <section class="flex flex-col gap-2">
    <h2 class="text-muted-foreground text-xs leading-4 font-medium">In OwnMCP, {name} can</h2>
    <div class="bg-background overflow-hidden rounded-[10px] border">
      <div class="flex h-14 items-center gap-3 px-4">
        <div class="flex min-w-0 grow flex-col">
          <label for="desktop-control" class="truncate text-sm leading-5 font-medium">Change OwnMCP settings</label>
          <p class="text-muted-foreground truncate text-xs leading-4">Pause accounts, set limits and working times when you ask it to</p>
        </div>
        <Switch id="desktop-control" checked={profile.desktopControl} disabled={pending} onCheckedChange={change} />
      </div>
    </div>
  </section>
{/if}
{#if failure !== undefined}
  <p role="alert" class="text-destructive text-sm">{failure}</p>
{/if}
