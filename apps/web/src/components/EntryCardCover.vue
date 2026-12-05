<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { entryCardMediaRef, entryStackLayerStyle, entryStackLayers, type EntryStackMedia } from '../entry-media-stack.js';
import CardCoverFallback from './CardCoverFallback.vue';
import EntryStackFit from './EntryStackFit.vue';
import LazyCardImage from './LazyCardImage.vue';

const props = defineProps<{
  entry: EntryStackMedia & { title: string; coverText?: string | null | undefined; previewRef?: string | null };
  api: { assetUrl(path: string): string };
}>();

const PREVIEW_DELAY = 500;
const PRESS_SLOP = 10;
const ROTATION_INTERVAL = 2000;
const ROTATION_DURATION = 320;

const cover = ref<HTMLDivElement | null>(null);
const frontIndex = ref(0);
const rotating = ref(false);
const layers = computed<readonly string[]>((previous) => {
  const { coverRef, previewRef, previewRefs } = props.entry;
  const next = entryStackLayers({ coverRef, previewRefs: previewRefs?.length ? previewRefs : previewRef ? [previewRef] : [] });
  return previous?.length === next.length && previous.every((layer, index) => layer === next[index])
    ? previous : next;
});
const positions = computed(() => layers.value.map((_, index) => entryStackLayerStyle(index, layers.value.length)));

let card: HTMLElement | null = null;
let timer: number | undefined;
let hovering = false;
let touchPress: { id: number; x: number; y: number } | null = null;
let suppressClick = false;
let hasRotated = false;
let animations: Animation[] = [];
let resetFade: Animation | undefined;

function stage(): HTMLDivElement | null | undefined {
  return cover.value?.querySelector<HTMLDivElement>('.entry-stack-fit');
}

function motionAllowed(): boolean {
  return !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

function layerSlot(index: number): number {
  const count = layers.value.length;
  return (index - frontIndex.value + count) % count;
}

function cancelAnimations(): void {
  for (const animation of animations) animation.cancel();
  animations = [];
}

function resetCover(fade: boolean): void {
  window.clearTimeout(timer);
  timer = undefined;
  cancelAnimations();
  resetFade?.cancel();
  resetFade = undefined;
  frontIndex.value = 0;
  rotating.value = false;
  if (fade && hasRotated && motionAllowed()) {
    resetFade = stage()?.animate([{ opacity: 0.3 }, { opacity: 1 }], { duration: 140, easing: 'ease-out' });
  }
  hasRotated = false;
}

function preview(): void {
  timer = undefined;
  if ((!hovering && touchPress === null) || !motionAllowed()) {
    resetCover(false);
    return;
  }

  const images = [...(stage()?.querySelectorAll<HTMLImageElement>('img') ?? [])];
  const front = images[frontIndex.value];
  if (!front || typeof front.animate !== 'function') return;
  if (touchPress !== null) suppressClick = true;

  if (images.length === 1) {
    animations = [front.animate([
      { transform: 'translateX(0)' },
      { transform: 'translateX(-4px)' },
      { transform: 'translateX(4px)' },
      { transform: 'translateX(-2px)' },
      { transform: 'translateX(0)' },
    ], { duration: 300, easing: 'ease-in-out' })];
    return;
  }

  const count = images.length;
  const nextFront = (frontIndex.value + 1) % count;
  const started = performance.now();
  rotating.value = true;
  hasRotated = true;
  const movement = images.map((image, index) => {
    const slot = layerSlot(index);
    const from = entryStackLayerStyle(slot, count);
    const to = entryStackLayerStyle((slot + count - 1) % count, count);
    const frames = slot === 0 ? [
      { ...from, opacity: 1 },
      { ...from, transform: 'translateX(70%) rotateY(calc(var(--entry-stack-angle, 30deg) + 12deg))', opacity: 0, offset: 0.6 },
      { ...to, zIndex: '0', opacity: 0, offset: 0.62 },
      { ...to, zIndex: '0', opacity: 1 },
    ] : [
      { left: from.left, top: from.top, height: from.height },
      { left: to.left, top: to.top, height: to.height },
    ];
    return image.animate(frames, { duration: ROTATION_DURATION, easing: 'ease-in-out', fill: 'forwards' });
  });

  animations = movement;
  movement[frontIndex.value]?.addEventListener('finish', async () => {
    if (animations !== movement) return;
    frontIndex.value = nextFront;
    // Hold the final frame until Vue has committed the new slot styles.
    await nextTick();
    if (animations !== movement) return;
    cancelAnimations();
    rotating.value = false;
    timer = window.setTimeout(preview, Math.max(0, ROTATION_INTERVAL - (performance.now() - started)));
  }, { once: true });
}

function enter(event: PointerEvent): void {
  if (event.pointerType !== 'mouse' || event.buttons !== 0 || hovering || touchPress !== null) return;
  hovering = true;
  if (layers.value.length > 0 && motionAllowed()) timer = window.setTimeout(preview, PREVIEW_DELAY);
}

function leave(event: PointerEvent): void {
  if (event.pointerType !== 'mouse' || !hovering) return;
  hovering = false;
  resetCover(true);
}

function clearClickSuppression(): void {
  suppressClick = false;
}

function press(event: TouchEvent): void {
  clearClickSuppression();
  if (event.touches.length !== 1) {
    endPress();
    return;
  }
  const finger = event.changedTouches[0];
  if (!finger || !motionAllowed() || layers.value.length === 0) return;
  if (!(event.target instanceof Node) || !cover.value?.contains(event.target)) return;

  hovering = false;
  resetCover(false);
  touchPress = { id: finger.identifier, x: finger.clientX, y: finger.clientY };
  timer = window.setTimeout(preview, PREVIEW_DELAY);
}

function endPress(): void {
  if (touchPress === null) return;
  touchPress = null;
  resetCover(true);
}

function movePress(event: TouchEvent): void {
  const press = touchPress;
  if (press === null) return;
  const finger = Array.from(event.changedTouches).find(touch => touch.identifier === press.id);
  if (finger && Math.hypot(finger.clientX - press.x, finger.clientY - press.y) > PRESS_SLOP) endPress();
}

function release(event: TouchEvent): void {
  if (touchPress !== null && Array.from(event.changedTouches).some(touch => touch.identifier === touchPress?.id)) endPress();
}

function preventPreviewClick(event: MouseEvent): void {
  if (!suppressClick || event.detail === 0) return;
  suppressClick = false;
  event.preventDefault();
  event.stopImmediatePropagation();
}

function preventPreviewMenu(event: MouseEvent): void {
  if (touchPress !== null || suppressClick) event.preventDefault();
}

watch(layers, () => {
  resetCover(false);
  if ((hovering || touchPress !== null) && layers.value.length > 0 && motionAllowed()) {
    timer = window.setTimeout(preview, PREVIEW_DELAY);
  }
});

onMounted(() => {
  // The article includes the title and any corner actions as part of the same hover target.
  card = cover.value?.closest('article') ?? null;
  card?.addEventListener('pointerenter', enter);
  // A card rendered underneath the cursor can receive movement before a fresh pointer entry.
  card?.addEventListener('pointermove', enter, { passive: true });
  card?.addEventListener('pointerdown', clearClickSuppression);
  card?.addEventListener('pointerleave', leave);
  card?.addEventListener('pointercancel', leave);
  card?.addEventListener('touchstart', press, { passive: true });
  card?.addEventListener('touchmove', movePress, { passive: true });
  card?.addEventListener('touchend', release, { passive: true });
  card?.addEventListener('touchcancel', endPress, { passive: true });
  card?.addEventListener('click', preventPreviewClick, true);
  card?.addEventListener('contextmenu', preventPreviewMenu);
});

onBeforeUnmount(() => {
  card?.removeEventListener('pointerenter', enter);
  card?.removeEventListener('pointermove', enter);
  card?.removeEventListener('pointerdown', clearClickSuppression);
  card?.removeEventListener('pointerleave', leave);
  card?.removeEventListener('pointercancel', leave);
  card?.removeEventListener('touchstart', press);
  card?.removeEventListener('touchmove', movePress);
  card?.removeEventListener('touchend', release);
  card?.removeEventListener('touchcancel', endPress);
  card?.removeEventListener('click', preventPreviewClick, true);
  card?.removeEventListener('contextmenu', preventPreviewMenu);
  resetCover(false);
});
</script>

<template>
  <div ref="cover" class="entry-stack">
    <EntryStackFit v-if="layers.length > 0" :paused="rotating">
      <LazyCardImage
        v-for="(mediaRef, index) in layers"
        :key="mediaRef"
        class="entry-stack-image"
        :class="{ 'is-front': index === frontIndex }"
        :src="api.assetUrl(entryCardMediaRef(mediaRef))"
        :alt="entry.title"
        :style="positions[layerSlot(index)]"
        loading="lazy"
        decoding="async"
      />
    </EntryStackFit>
    <span v-else class="entry-placeholder t3-library-text" aria-hidden="true">
      <CardCoverFallback :title="entry.title" :text="entry.coverText" />
    </span>
    <slot />
  </div>
</template>

<style scoped>
.entry-stack { position: relative; aspect-ratio: 4 / 3; overflow: hidden; isolation: isolate; background: var(--surface-muted); perspective: 28rem; perspective-origin: 50% 50%; transform-style: preserve-3d; }
@media (pointer: coarse) {
  .entry-stack { -webkit-touch-callout: none; user-select: none; }
  /* Keep the native WebView's image long-press behavior out of the card gesture. */
  .entry-stack-image { pointer-events: none; }
}
.entry-stack-image { position: absolute; display: block; box-sizing: border-box; border: 1px solid var(--entry-cover-border, color-mix(in srgb, var(--border-subtle) 75%, transparent)); border-radius: var(--entry-cover-radius, 0.15rem); box-shadow: var(--entry-cover-shadow, 0 0.18rem 0.45rem rgb(15 23 42 / 16%)); transform-style: preserve-3d; }
.entry-stack-image.is-front { box-shadow: var(--entry-cover-shadow, 0 0.28rem 0.7rem rgb(15 23 42 / 22%)); }
.entry-placeholder { position: absolute; inset: 0; display: grid; place-items: center; color: var(--tag-text); background: var(--tag-background); font-size: 2rem; font-weight: 850; }
</style>
