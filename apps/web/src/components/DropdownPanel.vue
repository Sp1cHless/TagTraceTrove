<script setup lang="ts">
import WallpaperBackdrop from './WallpaperBackdrop.vue';
</script>

<template>
  <div class="dropdown-panel">
    <WallpaperBackdrop />
    <div class="dropdown-options">
      <slot />
    </div>
  </div>
</template>

<style scoped>
/* Only the options scroll. Keep the wallpaper aligned with the page. */
.dropdown-panel {
  position: absolute;
  left: 0;
  display: grid;
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  background: var(--surface);
}
.dropdown-options {
  display: grid;
  gap: 0.1rem;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  padding: 0.3rem;
}
</style>
