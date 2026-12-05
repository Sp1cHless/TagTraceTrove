<script setup lang="ts">
import { onBeforeUnmount, onMounted, onUpdated, ref } from 'vue';

const props = defineProps<{ paused?: boolean }>();

const stage = ref<HTMLDivElement | null>(null);
let observer: ResizeObserver | undefined;
let frame: number | undefined;

const WIDE_STACK_START = 256;
const WIDE_STACK_FULL = 384;

function fit(): void {
  const element = stage.value;
  // The animated bounds include the outgoing image's travel outside the stack.
  if (!element || props.paused) return;

  const images = element.querySelectorAll('img');
  const width = element.clientWidth;
  const height = element.clientHeight;
  if (width === 0 || height === 0) return;

  const extraWidth = images.length > 1 ? Math.max(0, width - WIDE_STACK_START) : 0;
  const wideAmount = Math.min(1, extraWidth / (WIDE_STACK_FULL - WIDE_STACK_START));
  element.style.perspective = extraWidth > 0 ? `calc(28rem + ${extraWidth * 1.5}px)` : '';
  if (wideAmount > 0) {
    element.style.setProperty('--entry-stack-angle', `${30 - 12 * wideAmount}deg`);
  } else {
    element.style.removeProperty('--entry-stack-angle');
  }

  let nextScale = 1;
  let x = 0;
  let y = 0;

  if (images.length > 1) {
    const area = element.getBoundingClientRect();
    const scaleX = area.width / width;
    const scaleY = area.height / height;
    let left = Infinity;
    let right = -Infinity;
    let top = Infinity;
    let bottom = -Infinity;

    for (const image of images) {
      if (!image.naturalWidth || !image.naturalHeight) continue;
      const bounds = image.getBoundingClientRect();
      // Undo the previous group transform to recover the original projection.
      left = Math.min(left, (bounds.left - area.left) / scaleX);
      right = Math.max(right, (bounds.right - area.left) / scaleX);
      top = Math.min(top, (bounds.top - area.top) / scaleY);
      bottom = Math.max(bottom, (bounds.bottom - area.top) / scaleY);
    }

    const inset = Math.min(4, width * 0.02, height * 0.02);
    const projectedWidth = right - left;
    if (left < -0.5 || right > width + 0.5 || (wideAmount > 0 && projectedWidth > width - 2 * inset)) {
      nextScale = Math.min(1, (width - 2 * inset) / projectedWidth, (height - 2 * inset) / (bottom - top));
      x = Math.max(inset - left * nextScale, Math.min(0, width - inset - right * nextScale));
      y = Math.max(inset - top * nextScale, Math.min(0, height - inset - bottom * nextScale));
    }
    if (wideAmount > 0 && Number.isFinite(right)) {
      const rightGap = width - inset - (right * nextScale + x);
      x += Math.max(0, rightGap) * wideAmount;
    }
  }

  const transform = x === 0 && y === 0 && nextScale === 1
    ? '' : `translate(${x}px, ${y}px) scale(${nextScale})`;
  if (element.style.transform !== transform) element.style.transform = transform;
}

function scheduleFit(): void {
  if (frame !== undefined) return;
  frame = requestAnimationFrame(() => {
    frame = undefined;
    fit();
  });
}

onMounted(() => {
  if (stage.value && typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(scheduleFit);
    observer.observe(stage.value);
  }
  scheduleFit();
});
onUpdated(scheduleFit);
onBeforeUnmount(() => {
  observer?.disconnect();
  if (frame !== undefined) cancelAnimationFrame(frame);
});
</script>

<template>
  <div ref="stage" class="entry-stack-fit" @load.capture="scheduleFit" @error.capture="scheduleFit">
    <slot />
  </div>
</template>

<style scoped>
.entry-stack-fit {
  position: absolute;
  inset: 0;
  perspective: inherit;
  perspective-origin: inherit;
  transform-origin: 0 0;
}
</style>
