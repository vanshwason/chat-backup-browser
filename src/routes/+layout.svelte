<script lang="ts">
import favicon from '$lib/assets/favicon.png';
import { isElectronApp } from '$lib/helpers/responsive';
import * as m from '$lib/paraglide/messages';
import '../app.css';

let { children } = $props();
</script>

<svelte:head>
	<link rel="icon" href={favicon} />
	<!-- On the web, keep the search-friendly title from app.html -->
	{#if isElectronApp()}
		<title>{m.app_title()}</title>
	{/if}
</svelte:head>

{@render children()}
