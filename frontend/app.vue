<script setup lang="ts">
useSeoMeta({
	title: 'Humble'
})
</script>

<template>
	<div class="container">
		<main-header />

		<extra-filters />

		<search-filters />

		<main-chart />

		<dashboard-container />
	</div>
</template>
