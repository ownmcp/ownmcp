<script lang="ts">
  import { onMount, tick } from "svelte";
  import * as Sidebar from "$lib/components/ui/sidebar/index.js";
  import ActivityIcon from "@lucide/svelte/icons/activity";
  import PlugIcon from "@lucide/svelte/icons/plug";
  import SettingsIcon from "@lucide/svelte/icons/settings";
  import { currentLocation, go } from "$lib/history.svelte.ts";
  import { followLinks } from "$lib/links.ts";
  import { destinationOf, linkPath, noInstalledTools, sectionPath, sections, type Section } from "$lib/routes.ts";
  import { linksApplied, listenForLinks, shown } from "$lib/shell.ts";
  import Activity from "./views/Activity.svelte";
  import Assistant from "./views/Assistant.svelte";
  import Assistants from "./views/Assistants.svelte";
  import Integration from "./views/Integration.svelte";
  import Settings from "./views/Settings.svelte";
  import Tool from "./views/Tool.svelte";

  const icons = { assistants: PlugIcon, activity: ActivityIcon, settings: SettingsIcon } satisfies Record<Section, unknown>;
  const entries = Object.entries(sections) as [Section, string][];

  let location = $derived(currentLocation());
  let destination = $derived(destinationOf(location));

  const open = (link: string, replace: boolean) => {
    const path = linkPath(link, noInstalledTools);
    if (path !== undefined) go(path, { replace });
  };

  const follow = (event: MouseEvent, path: string) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (path !== location) go(path);
  };

  const report = () => tick().then(() => shown(document.querySelector<HTMLElement>("[data-location]")?.dataset.location ?? ""));

  onMount(() => {
    void followLinks(listenForLinks, { open, go: (path, replace) => go(path, { replace }), committed: tick, applied: linksApplied, report });
  });
</script>

<Sidebar.Provider>
  <Sidebar.Root>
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
    <main class="flex flex-1 flex-col gap-6 p-8" data-location={location}>
      {#key location}
        {#if destination.view === "section" && destination.section === "activity"}
          <Activity />
        {:else if destination.view === "section" && destination.section === "assistants"}
          <Assistants />
        {:else if destination.view === "assistant"}
          <Assistant id={destination.id} />
        {:else if destination.view === "section"}
          <Settings />
        {:else if destination.view === "integration"}
          <Integration id={destination.id} />
        {:else}
          <Tool {location} integration={destination.integration} name={destination.name} inputs={destination.inputs} />
        {/if}
      {/key}
    </main>
  </Sidebar.Inset>
</Sidebar.Provider>
