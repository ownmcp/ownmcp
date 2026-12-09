<script lang="ts">
	import { cn, type WithElementRef } from "$lib/utils.js";
	import { useSidebar } from "./context.svelte.js";
	import type { HTMLAttributes } from "svelte/elements";

	let {
		ref = $bindable(null),
		class: className,
		children,
		...restProps
	}: WithElementRef<HTMLAttributes<HTMLDivElement>> = $props();

	const sidebar = useSidebar();

	const motion = "duration-(--sidebar-duration) ease-(--sidebar-ease)";

	let grip: { readonly x: number; readonly width: number } | undefined;

	const grab = (event: PointerEvent & { currentTarget: HTMLDivElement }) => {
		if (event.button !== 0) return;
		event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		grip = { x: event.clientX, width: sidebar.width };
		sidebar.resizing = true;
	};

	const drag = (event: PointerEvent) => {
		if (grip !== undefined) sidebar.resize(grip.width + event.clientX - grip.x);
	};

	const release = () => {
		grip = undefined;
		sidebar.resizing = false;
	};

	const dismiss = () => sidebar.setOpenMobile(false);

	const follow = (event: MouseEvent) => {
		if (sidebar.floating && event.defaultPrevented && event.target instanceof Element && ref?.contains(event.target.closest("a[href]"))) dismiss();
	};

	$effect(() => {
		if (!sidebar.docked) release();
	});
</script>

<svelte:document onclick={follow} />

<div
	data-slot="sidebar"
	data-state={sidebar.state}
	data-mode={sidebar.isMobile ? "floating" : "docked"}
	inert={!sidebar.visible}
	class={cn("relative shrink-0 transition-[width]", motion, sidebar.docked ? "w-(--sidebar-width)" : "w-0")}
>
	<div
		bind:this={ref}
		id={sidebar.id}
		data-slot="sidebar-inner"
		data-sidebar="sidebar"
		role={sidebar.isMobile ? "dialog" : undefined}
		aria-modal={sidebar.isMobile ? "true" : undefined}
		aria-label={sidebar.isMobile ? "Sidebar" : undefined}
		class={cn(
			"flex w-(--sidebar-width) flex-col bg-sidebar text-sidebar-foreground",
			motion,
			sidebar.isMobile
				? "fixed inset-y-2 left-2 z-50 overflow-hidden rounded-[14px] border shadow-[0_16px_32px_0_#00000038]"
				: "absolute inset-y-0 left-0",
			sidebar.visible
				? "visible translate-x-0 opacity-100 transition-[opacity,translate]"
				: "invisible -translate-x-8 opacity-0 transition-[opacity,translate,visibility]",
			className
		)}
		{...restProps}
	>
		{@render children?.()}
	</div>
	{#if sidebar.docked}
		<div
			data-slot="sidebar-edge"
			data-resizing={sidebar.resizing}
			aria-hidden="true"
			class="absolute inset-y-0 -right-1 z-20 w-2 cursor-col-resize touch-none after:absolute after:inset-y-0 after:left-[3px] after:w-[2px] hover:after:bg-border data-[resizing=true]:after:bg-border"
			onpointerdown={grab}
			onpointermove={drag}
			onpointerup={release}
			onpointercancel={release}
			onlostpointercapture={release}
		></div>
	{/if}
</div>
{#if sidebar.isMobile}
	<div
		data-slot="sidebar-scrim"
		data-state={sidebar.state}
		aria-hidden="true"
		class={cn(
			"fixed inset-0 z-40 bg-[#00000033]",
			motion,
			sidebar.visible ? "visible opacity-100 transition-opacity" : "invisible opacity-0 transition-[opacity,visibility]"
		)}
		onmousedown={(event) => event.preventDefault()}
		onclick={dismiss}
	></div>
{/if}
