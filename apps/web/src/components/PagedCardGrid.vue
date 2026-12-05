<script setup lang="ts" generic="T extends { id: number }">
import { computed, onMounted, ref, watch } from 'vue';
import CardPagination from './CardPagination.vue';
import { useCardGridLayout } from '../card-grid-layout.js';
import { useNavigationMemory } from '../navigation-memory.js';

/**
 * THE shared paged card grid: every view that can show a large number of
 * cards can use this component. Page size follows the row preference and
 * the number of columns the layout gives the grid. The page bar appears
 * above and below the cards when there is more than one page.
 *
 * `layout` is the Gallery's own card shape. A horizontal card needs room for a
 * title beside its cover, so it never packs the way the wall does: at most two
 * per row — one on each side of the page's centre axis — and the page then
 * carries twice the rows, which keeps the page count in the same range.
 */
const props = withDefaults(defineProps<{
  items: T[];
  /** Extra marker classes the pages/tests expect on the grid element. */
  gridClass?: string;
  gridTestid?: string | undefined;
  pageKey?: string;
  /** When supplied with externalPage, items is already one server page. */
  totalItems?: number | undefined;
  externalPage?: number | undefined;
  layout?: 'vertical' | 'horizontal';
}>(), {
  gridClass: '',
  gridTestid: undefined,
  pageKey: '',
  layout: 'vertical',
});

const emit = defineEmits<{
  'update:page': [page: number];
  'update:page-size': [pageSize: number];
}>();
const navigationMemory = useNavigationMemory();

const horizontal = computed(() => props.layout === 'horizontal');
const { pageSize, gridStyle } = useCardGridLayout(horizontal);
const mounted = ref(false);
onMounted(() => { mounted.value = true; });

const serverPaging = computed(() => props.totalItems !== undefined && props.externalPage !== undefined);
const serverPageSize = computed(() => Math.min(100, pageSize.value));
const pageCount = computed(() => Math.max(1, Math.ceil(
  (serverPaging.value ? props.totalItems! : props.items.length)
    / (serverPaging.value ? serverPageSize.value : pageSize.value),
)));
const page = ref(serverPaging.value
  ? props.externalPage!
  : (props.pageKey ? (navigationMemory.pages.get(props.pageKey) ?? 1) : 1));

watch(() => props.pageKey, (nextKey) => {
  if (!serverPaging.value) {
    page.value = nextKey ? (navigationMemory.pages.get(nextKey) ?? 1) : 1;
  }
});

watch(() => props.externalPage, (nextPage) => {
  if (serverPaging.value && nextPage !== undefined) page.value = nextPage;
});

watch([serverPaging, serverPageSize, mounted], ([isServerPaging, nextPageSize, ready]) => {
  if (isServerPaging && ready) emit('update:page-size', nextPageSize);
}, { immediate: true });

watch([pageSize, () => serverPaging.value ? props.totalItems : props.items.length], () => {
  if (page.value > pageCount.value) {
    setPage(pageCount.value);
  }
});

const visibleItems = computed(() => {
  if (serverPaging.value) return props.items;
  // A remembered page can outlive the data that justified it — the temporary
  // batch review reuses one key per Gallery, so a page number from a longer
  // earlier batch would slice past the end of a shorter one and render nothing.
  // Bounding by the current page count makes that impossible.
  const currentPage = Math.min(page.value, pageCount.value);
  const start = (currentPage - 1) * pageSize.value;
  return props.items.slice(start, start + pageSize.value);
});

function setPage(next: number): void {
  const bounded = Math.min(Math.max(1, Math.floor(next)), pageCount.value);
  page.value = bounded;
  if (props.pageKey) navigationMemory.pages.set(props.pageKey, bounded);
  if (serverPaging.value) emit('update:page', bounded);
}
</script>

<template>
  <CardPagination
    v-if="pageCount > 1"
    :page="page"
    :page-count="pageCount"
    @update:page="setPage"
  />
  <div
    class="paged-grid"
    :class="[gridClass, { 'is-horizontal': horizontal }]"
    :style="gridStyle"
    :data-testid="gridTestid"
    :data-layout="layout"
  >
    <slot :items="visibleItems" />
  </div>
  <CardPagination
    v-if="pageCount > 1"
    :page="page"
    :page-count="pageCount"
    @update:page="setPage"
  />
</template>

<style scoped>
.paged-grid {
  display: grid;
  gap: 0.8rem;
}
</style>
