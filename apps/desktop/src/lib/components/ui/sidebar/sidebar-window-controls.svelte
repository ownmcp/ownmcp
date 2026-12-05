<script lang="ts">
	import { cn } from "$lib/utils.js";
	import { useSidebar } from "./context.svelte.js";

	const sidebar = useSidebar();
</script>

<div
	data-slot="sidebar-window-controls"
	data-tauri-drag-region
	aria-hidden="true"
	class={cn(
		"shrink-0 self-stretch transition-[width,margin] duration-(--sidebar-duration) ease-(--sidebar-ease)",
		sidebar.docked ? "-mr-2 ml-px w-0" : "w-[67px]"
	)}
></div>
