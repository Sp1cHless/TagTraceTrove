<script setup lang="ts">
import { useI18n } from '../i18n.js';
import EntryCardCover from './EntryCardCover.vue';

/**
 * THE shared work-card, used identically by the Gallery grid, Recently
 * viewed, View later and Collection member lists. Visual source of truth:
 * the Gallery grid card (stacked covers + title + type + optional note).
 */
export interface EntryCardEntry {
  id: number;
  title: string;
  type: string;
  coverRef: string | null;
  previewRefs: readonly string[];
  /** What the cover slot shows when there is no image; the server picks it per work. */
  coverText?: string | null | undefined;
}

defineProps<{
  api: GalleryApiLike;
  entry: EntryCardEntry;
  /** Optional muted footnote under the meta (e.g. view count). */
  note?: string | null;
  /** Selection state used by edit-mode cards without changing their shared media layout. */
  pressed?: boolean | undefined;
  /** Optional legacy hook for parent interactions while the shared card owns rendering. */
  mainClass?: string;
}>();

const emit = defineEmits<{ open: [] }>();

const { t } = useI18n();

interface GalleryApiLike {
  assetUrl(path: string): string;
}
</script>

<template>
  <article class="entry-card" data-testid="shared-entry-card">
    <button type="button" :class="['entry-card-main', mainClass]" :data-entry-id="entry.id" :aria-pressed="pressed" @click="emit('open')">
      <EntryCardCover :api="api" :entry="entry" />
      <span class="entry-meta">
        <strong class="t3-library-text">{{ entry.title }}</strong>
        <small>{{ entry.type }}</small>
        <small v-if="note" class="entry-usage-note" data-testid="shared-card-note">{{ note }}</small>
      </span>
    </button>
    <slot name="corner" />
  </article>
</template>

<style scoped>
.entry-card { position: relative; min-width: 0; overflow: hidden; border: 1px solid var(--border-subtle); border-radius: var(--radius-card); background: var(--surface-muted); }
.entry-card:hover, .entry-card:focus-within { border-color: var(--accent); transform: translateY(-1px); }
.entry-card-main { display: block; width: 100%; padding: 0; border: 0; color: var(--text-primary); background: transparent; font: inherit; text-align: left; cursor: pointer; }
.entry-card-main:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.entry-meta { display: grid; gap: 0.25rem; padding: 0.85rem; }
.entry-meta small { color: var(--text-muted); }
.entry-usage-note { color: var(--text-muted); }
</style>
