<script lang="ts">
  import { onMount } from "svelte";
  import { DateTime, Effect, Fiber, Stream } from "effect";
  import { catalog } from "@ownmcp/contracts/errors";
  import type { ClientProfile } from "@ownmcp/actions/registry";
  import BotIcon from "@lucide/svelte/icons/bot";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import { go } from "$lib/history.svelte.ts";
  import { pathOf } from "$lib/routes.ts";
  import { readings } from "$lib/setting.ts";
  import { engine, enginePhases } from "$lib/shell.ts";
  import { usedAgo } from "$lib/used.ts";

  let profiles = $state<readonly ClientProfile[] | undefined>(undefined);
  let failure = $state<string | undefined>(undefined);
  let now = $state(new Date());

  const read = Effect.scoped(Effect.flatMap(engine, (client) => Effect.map(client["client list"]({}), (answer) => answer.profiles)));

  onMount(() => {
    const watching = Effect.runFork(
      Stream.runForEach(readings(enginePhases, read), (reading) =>
        Effect.sync(() => {
          if ("failure" in reading) failure = reading.failure;
          else {
            profiles = reading.answer;
            failure = undefined;
          }
        }),
      ),
    );
    const refresh = () =>
      void Effect.runFork(
        Effect.match(read, {
          onFailure: (error) => {
            failure = catalog[error._tag].summary;
          },
          onSuccess: (answer) => {
            profiles = answer;
            failure = undefined;
          },
        }),
      );
    const tick = setInterval(() => {
      now = new Date();
    }, 60_000);
    window.addEventListener("focus", refresh);
    return () => {
      clearInterval(tick);
      window.removeEventListener("focus", refresh);
      void Effect.runFork(Fiber.interrupt(watching));
    };
  });

  const open = (event: MouseEvent, path: string) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    go(path);
  };
</script>

<h1 class="text-2xl font-semibold">Assistants</h1>
{#if profiles !== undefined}
  <ul class="bg-background divide-border flex flex-col divide-y overflow-hidden rounded-[10px] border">
    {#each profiles as profile (profile.id)}
      {@const path = pathOf({ view: "assistant", id: profile.id })}
      <li>
        <a href={path} onclick={(event) => open(event, path)} class="flex h-16 items-center gap-3 px-4">
          <span class="bg-muted flex size-10 shrink-0 items-center justify-center rounded-lg"><BotIcon class="size-5" /></span>
          <span class="flex min-w-0 grow flex-col">
            <span class="truncate text-sm leading-5 font-medium">{profile.label ?? profile.id}</span>
            <span class="text-muted-foreground truncate text-sm leading-5">{usedAgo(profile.usedAt === undefined ? undefined : DateTime.toDateUtc(profile.usedAt), now)}</span>
          </span>
          <span class="text-muted-foreground w-28 shrink-0 text-sm leading-5">This device</span>
          <span class="flex size-8 shrink-0 items-center justify-center rounded-lg"><ChevronRightIcon class="text-muted-foreground size-4" /></span>
        </a>
      </li>
    {/each}
  </ul>
{/if}
{#if failure !== undefined}
  <p role="alert" class="text-destructive text-sm">{failure}</p>
{/if}
