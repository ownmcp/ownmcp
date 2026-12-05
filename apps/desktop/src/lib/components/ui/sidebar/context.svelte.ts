import { getContext, setContext } from "svelte";
import { IsMobile } from "$lib/hooks/is-mobile.svelte.js";
import { SIDEBAR_KEYBOARD_SHORTCUT, SIDEBAR_WIDTH, SIDEBAR_WIDTH_MAX, SIDEBAR_WIDTH_MIN } from "./constants.js";

class SidebarState {
	readonly id: string;
	open = $state(true);
	openMobile = $state(false);
	width = $state(SIDEBAR_WIDTH);
	resizing = $state(false);
	opener = $state<HTMLElement | null>(null);
	#isMobile = new IsMobile();
	visible = $derived(this.#isMobile.current ? this.openMobile : this.open);
	docked = $derived(!this.#isMobile.current && this.open);
	floating = $derived(this.#isMobile.current && this.openMobile);
	state = $derived(this.visible ? "expanded" : "collapsed");

	constructor(id: string) {
		this.id = id;
	}

	get isMobile() {
		return this.#isMobile.current;
	}

	handleShortcutKeydown = (e: KeyboardEvent) => {
		if (e.key === SIDEBAR_KEYBOARD_SHORTCUT && (e.metaKey || e.ctrlKey)) {
			e.preventDefault();
			this.toggle();
		} else if (e.key === "Escape" && this.floating) {
			e.preventDefault();
			this.openMobile = false;
		}
	};

	setOpenMobile = (value: boolean) => {
		this.openMobile = value;
	};

	toggle = () => {
		if (this.#isMobile.current) this.openMobile = !this.openMobile;
		else this.open = !this.open;
	};

	resize = (width: number) => {
		this.width = Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(width)));
	};
}

const SYMBOL_KEY = "scn-sidebar";

export function setSidebar(id: string): SidebarState {
	return setContext(Symbol.for(SYMBOL_KEY), new SidebarState(id));
}

export function useSidebar(): SidebarState {
	return getContext(Symbol.for(SYMBOL_KEY));
}
