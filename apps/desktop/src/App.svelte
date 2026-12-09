<script lang="ts">
  import { onMount, tick } from "svelte";
  import { Separator } from "$lib/components/ui/separator/index.js";
  import * as Sidebar from "$lib/components/ui/sidebar/index.js";
  import ActivityIcon from "@lucide/svelte/icons/activity";
  import PlugIcon from "@lucide/svelte/icons/plug";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import { currentLocation, go } from "$lib/history.svelte.ts";
  import { followLinks, pace } from "$lib/links.ts";
  import { destinationOf, linkPath, noInstalledTools, sectionPath, sections, type Section } from "$lib/routes.ts";
  import { mac } from "$lib/platform.ts";
  import { linksApplied, listenForLinks, shown } from "$lib/shell.ts";
  import Assistant from "./views/Assistant.svelte";
  import Assistants from "./views/Assistants.svelte";
  import Settings from "./views/Settings.svelte";
  import Tool from "./views/Tool.svelte";

  const icons = { assistants: PlugIcon, activity: ActivityIcon, settings: SettingsIcon } satisfies Record<Section, unknown>;
  const entries = Object.entries(sections) as [Section, string][];

  let location = $derived(currentLocation());
  let destination = $derived(destinationOf(location));
  let assistant = $state<string | undefined>(undefined);
  let heading = $state<HTMLHeadingElement | undefined>(undefined);
  let headed: string | undefined;
  let title = $derived.by(() => {
    switch (destination.view) {
      case "section":
        return sections[destination.section];
      case "assistant":
        return assistant ?? "Assistant";
      case "integration":
        return destination.id;
      case "tool":
        return destination.name;
    }
  });

  const follow = (event: MouseEvent, path: string) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (path !== location) go(path);
    requestAnimationFrame(() => heading?.focus());
  };

  $effect(() => {
    const at = location;
    if (headed !== undefined && headed !== at) heading?.focus();
    headed = at;
  });

  const report = () => tick().then(() => shown(document.querySelector<HTMLElement>("[data-location]")?.dataset.location ?? ""));

  onMount(() => {
    void followLinks(listenForLinks, {
      path: (link) => linkPath(link, noInstalledTools),
      go: (path, replace) => {
        go(path, { replace });
        if (replace) headed = currentLocation();
      },
      committed: tick,
      applied: linksApplied,
      report,
      pause: (resume) => setTimeout(resume, pace),
    });
  });
</script>

<Sidebar.Provider>
  <Sidebar.Root>
    {#if mac}
      <div data-slot="sidebar-titlebar" data-tauri-drag-region class="h-10 shrink-0"></div>
    {/if}
    <Sidebar.Header>
      <span class="px-2 text-sm font-semibold">OwnMCP</span>
    </Sidebar.Header>
    <Sidebar.Content>
      <Sidebar.Group>
        <Sidebar.GroupLabel>Desktop app</Sidebar.GroupLabel>
        <Sidebar.GroupContent>
          <nav aria-label="Sections">
            <Sidebar.Menu>
              {#each entries as [section, label] (section)}
                {@const Icon = icons[section]}
                {@const path = sectionPath(section)}
                {@const active = (destination.view === "section" && destination.section === section) || (destination.view === "assistant" && section === "assistants")}
                <Sidebar.MenuItem>
                  <Sidebar.MenuButton isActive={active}>
                    {#snippet child({ props })}
                      <a href={path} aria-current={active ? "page" : undefined} onclick={(event) => follow(event, path)} {...props}>
                        <Icon />
                        <span>{label}</span>
                      </a>
                    {/snippet}
                  </Sidebar.MenuButton>
                </Sidebar.MenuItem>
              {/each}
            </Sidebar.Menu>
          </nav>
        </Sidebar.GroupContent>
      </Sidebar.Group>
    </Sidebar.Content>
  </Sidebar.Root>
  <Sidebar.Inset>
    <header class={["flex h-12 shrink-0 items-center gap-2 pr-6", mac ? "pl-[17px]" : "pl-[18px]"]} data-tauri-drag-region={mac ? "" : undefined}>
      {#if mac}
        <Sidebar.WindowControls />
      {/if}
      <Sidebar.Trigger />
      <Separator orientation="vertical" class="data-vertical:h-4 data-vertical:self-center" />
      <h1 bind:this={heading} tabindex="-1" class="min-w-0 truncate pl-2 text-sm font-semibold outline-none" data-tauri-drag-region={mac ? "" : undefined}>{title}</h1>
    </header>
    <Separator />
    <main class="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto p-6" data-location={location}>
      {#key location}
        {#if destination.view === "section" && destination.section === "activity"}
          <p class="text-muted-foreground text-sm">No activity yet.</p>
        {:else if destination.view === "section" && destination.section === "assistants"}
          <Assistants />
        {:else if destination.view === "assistant"}
          <Assistant id={destination.id} bind:label={assistant} />
        {:else if destination.view === "section"}
          <Settings />
        {:else if destination.view === "integration"}
          <p class="text-muted-foreground text-sm">Integration</p>
        {:else}
          <Tool {location} integration={destination.integration} inputs={destination.inputs} />
        {/if}
      {/key}
    </main>
  </Sidebar.Inset>
</Sidebar.Provider>
