<script setup lang="ts">
useSeoMeta({
	title: 'Humble'
})
</script>

<template>
	<div class="container">
		<main-header сlass="mb-5" :class="{ true: 'mb-25', false: '' }" />

		<extra-filters />

		<search-filters />

		<main-chart />

		<dashboard-container />
	</div>
</template>
