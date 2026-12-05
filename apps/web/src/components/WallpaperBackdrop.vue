<script setup lang="ts">
import { inject, ref, watch } from 'vue';
import { wallpaperViewportKey } from '../stores/wallpaper.js';

const props = defineProps<{ placement?: Record<string, string>; cssAligned?: boolean }>();
const viewport = inject(wallpaperViewportKey, null);
const backing = ref<HTMLDivElement | null>(null);
const tiles = ref<HTMLDivElement | null>(null);
let scheduleAlignment: (() => void) | undefined;

watch(() => [viewport?.value, backing.value, tiles.value] as const, ([page, box, layer], _previous, onCleanup) => {
  if (props.cssAligned || !page || !box || !layer) return;
  let frame: number | undefined;
  const panel = box.parentElement;

  function align(): void {
    frame = undefined;
    if (!page || !box || !layer || !box.clientWidth) return;
    const source = page.getBoundingClientRect();
    const target = box.getBoundingClientRect();
    layer.style.left = `${source.left - target.left}px`;
    layer.style.top = `${source.top - target.top}px`;
    layer.style.width = `${source.width}px`;
    layer.style.height = `${source.height}px`;
    if (panel?.getAnimations?.().some(animation => animation.playState === 'running')) schedule();
  }

  function schedule(): void {
    if (frame === undefined) frame = window.requestAnimationFrame(align);
  }

  scheduleAlignment = schedule;
  align();
  window.addEventListener('resize', schedule);
  window.addEventListener('scroll', schedule, { capture: true, passive: true });
  window.visualViewport?.addEventListener('resize', schedule);
  window.visualViewport?.addEventListener('scroll', schedule, { passive: true });
  panel?.addEventListener('transitionrun', schedule);
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : undefined;
  observer?.observe(box);
  onCleanup(() => {
    scheduleAlignment = undefined;
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    observer?.disconnect();
    window.removeEventListener('resize', schedule);
    window.removeEventListener('scroll', schedule, true);
    window.visualViewport?.removeEventListener('resize', schedule);
    window.visualViewport?.removeEventListener('scroll', schedule);
    panel?.removeEventListener('transitionrun', schedule);
  });
}, { flush: 'post' });

watch(() => props.placement, () => scheduleAlignment?.(), { flush: 'post' });
</script>

<template>
  <div v-if="viewport" ref="backing" class="wallpaper-backdrop" aria-hidden="true">
    <div ref="tiles" class="app-wallpaper" />
  </div>
</template>

<style scoped>
.wallpaper-backdrop {
  position: absolute;
  z-index: -1;
  inset: 0;
  overflow: hidden;
  border-radius: inherit;
  background: var(--page-background);
  pointer-events: none;
}
.wallpaper-backdrop .app-wallpaper { position: absolute; inset: auto; z-index: 0; }
.wallpaper-backdrop::after { position: absolute; inset: 0; content: ''; background: var(--surface); }
</style>
