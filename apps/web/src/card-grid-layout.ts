import { computed, onBeforeUnmount, onMounted, ref, toValue, type MaybeRef } from 'vue';
import { cardColumns, rowsPerPage } from './stores/preferences.js';
import { touchOnlyDevice } from './touch.js';

export function usesFixedCardColumns(): boolean {
  return (typeof document !== 'undefined' && document.querySelector('meta[name="t3-native-shell"]') !== null)
    || touchOnlyDevice();
}

/** Use the same track count for the card grid and its page requests. */
export function useCardGridLayout(horizontal: MaybeRef<boolean> = false) {
  const columnLimit = ref(6);
  const narrow = ref(false);
  const fixedColumns = usesFixedCardColumns();

  function atMost(rem: number): boolean {
    return window.matchMedia?.(`(max-width: ${rem}rem)`).matches ?? window.innerWidth <= rem * 16;
  }

  function measureViewport(): void {
    narrow.value = atMost(44);
    columnLimit.value = atMost(30) ? 2 : atMost(52) ? 3 : 6;
  }

  if (typeof window !== 'undefined') measureViewport();
  onMounted(() => window.addEventListener('resize', measureViewport));
  onBeforeUnmount(() => window.removeEventListener('resize', measureViewport));

  const columns = computed(() => {
    if (fixedColumns) return 2;
    return toValue(horizontal) ? (narrow.value ? 1 : 2) : Math.min(cardColumns.value, columnLimit.value);
  });
  const pageSize = computed(() => columns.value * rowsPerPage.value * (narrow.value || toValue(horizontal) ? 2 : 1));
  const gridStyle = computed(() => ({ gridTemplateColumns: `repeat(${columns.value}, minmax(0, 1fr))` }));

  return { pageSize, gridStyle };
}
