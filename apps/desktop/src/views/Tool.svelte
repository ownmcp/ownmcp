<script lang="ts">
  import { untrack } from "svelte";
  import { Input } from "$lib/components/ui/input/index.js";
  import { Label } from "$lib/components/ui/label/index.js";
  import { draftOf, keepDraft } from "$lib/drafts.ts";
  import type { Inputs } from "$lib/routes.ts";

  let { location, integration, name, inputs }: { location: string; integration: string; name: string; inputs: Inputs } = $props();
  let values = $state(untrack(() => draftOf(location, inputs).map(([key, value]) => ({ key, value }))));

  const edit = (index: number, value: string) => {
    const field = values[index];
    if (field === undefined) return;
    field.value = value;
    keepDraft(location, values.map((entry) => [entry.key, entry.value] as const));
  };
</script>

<div>
  <h1 class="text-2xl font-semibold">{name}</h1>
  <p class="text-muted-foreground text-sm">{integration}</p>
</div>
<form class="flex max-w-md flex-col gap-4" onsubmit={(event) => event.preventDefault()}>
  {#each values as field, index (index)}
    <div class="flex flex-col gap-2">
      <Label for={`input-${index}`}>{field.key}</Label>
      <Input id={`input-${index}`} name={field.key} value={field.value} oninput={(event) => edit(index, event.currentTarget.value)} />
    </div>
  {/each}
</form>
