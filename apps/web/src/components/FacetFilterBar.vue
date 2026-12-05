<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import type {
  FacetFilterCondition,
  FacetFilterOptions,
  RatingFilterCondition,
  RatingSort,
  UsageFilterCondition,
  UsageSort,
} from '@t3/shared';
import { useI18n } from '../i18n.js';

/**
 * Gallery filter state owned by GalleryApp: tag rows (AND inside a row and
 * across rows), one optional Author row (OR inside the author list, AND with
 * every tag row), rating rows (AND with everything) and an optional
 * high-to-low rating sort whose unrated entries sink to the bottom.
 */
export interface GalleryFacetFilters {
  conditions: FacetFilterCondition[];
  authorIds: number[];
  ratingConditions: RatingFilterCondition[];
  ratingSort: RatingSort | null;
  usageConditions: UsageFilterCondition[];
  usageSort: UsageSort | null;
}

type RowMode = 'tag' | 'author';

interface ChoiceOption {
  key: string;
  label: string;
  kind: RowMode;
  /** tag row only: undefined = facet not chosen yet, null = all tags. */
  facetId?: number | null;
  disabled: boolean;
}

interface ItemOption {
  id: number;
  name: string;
}

interface FilterRow {
  mode: RowMode;
  /** undefined = still choosing the Facet (tag rows only). */
  facetId: number | undefined | null;
  tagIds: number[];
  authorIds: number[];
  facetQuery: string;
  itemQuery: string;
  facetOpen: boolean;
  itemOpen: boolean;
}

const props = defineProps<{
  options: FacetFilterOptions;
  modelValue: GalleryFacetFilters;
  /** Render a disabled shell while options arrive; it reserves the default bar's space. */
  loading?: boolean;
  /** Author page mode: hide the Authors row (the author is fixed already). */
  hideAuthors?: boolean;
}>();

const emit = defineEmits<{
  'update:modelValue': [filters: GalleryFacetFilters];
}>();

const { t } = useI18n();

function freshRow(): FilterRow {
  return {
    mode: 'tag',
    facetId: undefined,
    tagIds: [],
    authorIds: [],
    facetQuery: '',
    itemQuery: '',
    facetOpen: false,
    itemOpen: false,
  };
}

interface RatingRow {
  slotId: number | undefined;
  operator: RatingFilterCondition['operator'];
  stars: number;
}

const rows = ref<FilterRow[]>([]);
const ratingRows = ref<RatingRow[]>([]);
const usageSortField = ref<string>('');
const sortSlotId = ref<number | undefined>(undefined);
const starValues: number[] = Array.from({ length: 10 }, (_, index) => (index + 1) / 2);
const itemInputs = ref<Array<HTMLInputElement | null>>([]);
const filterError = ref<string | null>(null);
const filterSurfaceOpen = ref(false);
let errorTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Rebuild the bar from the filters it was handed. The Gallery view unmounts this
 * component while an Entry is open, and Random/Author remount it too, so a fresh
 * mount has to restore the rows the model still describes instead of starting
 * blank while the filter keeps applying to the results.
 */
function hydrateFromModel(filters: GalleryFacetFilters): void {
  const tagRows: FilterRow[] = filters.conditions.map((condition) => ({
    ...freshRow(),
    facetId: condition.facetId,
    tagIds: [...condition.tagIds],
  }));
  const authorRows: FilterRow[] = filters.authorIds.length === 0
    ? []
    : [{ ...freshRow(), mode: 'author' as const, authorIds: [...filters.authorIds] }];
  const hydrated = [...tagRows, ...authorRows];
  rows.value = hydrated.length === 0 ? [freshRow()] : hydrated;
  ratingRows.value = filters.ratingConditions.map((condition) => ({
    slotId: condition.slotId,
    operator: condition.operator,
    stars: condition.stars ?? 3,
  }));
  sortSlotId.value = filters.ratingSort?.slotId;
  usageSortField.value = filters.usageSort?.field ?? '';
}

// Switching the active gallery resets the whole bar; edits inside the bar are
// the component's own state and are never overwritten from outside.
watch(() => props.options.entryType, () => {
  filterSurfaceOpen.value = false;
  hydrateFromModel(props.modelValue);
}, { immediate: true });

// An external reset (e.g. re-entering the same gallery after a delete) clears
// the filters to empty — mirror that in the rows. Self-emitted clears already
// left the rows empty, so they do not loop.
watch(
  () => props.modelValue.conditions.length
    + props.modelValue.authorIds.length
    + props.modelValue.ratingConditions.length
    + (props.modelValue.ratingSort === null ? 0 : 1)
    + props.modelValue.usageConditions.length
    + (props.modelValue.usageSort === null ? 0 : 1),
  (total) => {
    if (total === 0 && (rows.value.some((row) => (
      row.facetId !== undefined || row.tagIds.length > 0 || row.authorIds.length > 0
    )) || ratingRows.value.length > 0 || sortSlotId.value !== undefined
      || usageSortField.value !== '')) {
      rows.value = [freshRow()];
      ratingRows.value = [];
      usageSortField.value = '';
      sortSlotId.value = undefined;
      closeAllDropdowns();
    }
  },
);

function setItemInput(index: number, element: unknown): void {
  itemInputs.value[index] = element as HTMLInputElement | null;
}

function showFilterError(message: string): void {
  filterError.value = message;
  if (errorTimer) clearTimeout(errorTimer);
  errorTimer = setTimeout(() => {
    filterError.value = null;
  }, 3200);
}

function rowLabel(row: FilterRow): string {
  if (row.mode === 'author') return t('filter.authors');
  if (row.facetId === null) return t('filter.allTags');
  const facet = props.options.facets.find((candidate) => candidate.facetId === row.facetId);
  return facet ? facet.facetName : '';
}

function rowHint(row: FilterRow): string {
  if (row.mode === 'author') return t('filter.authorsHint');
  if (row.facetId === null) return t('filter.allTagsHint');
  const facet = props.options.facets.find((candidate) => candidate.facetId === row.facetId);
  return facet ? `${facet.sectionName} / ${facet.facetName}` : '';
}

function tagOptionsForRow(row: FilterRow): ItemOption[] {
  if (row.mode === 'author') {
    return props.options.authors.map((author) => ({ id: author.authorId, name: author.name }));
  }
  if (row.facetId === null) {
    return props.options.allTags.map((tag) => ({ id: tag.tagId, name: tag.name }));
  }
  const facet = props.options.facets.find((candidate) => candidate.facetId === row.facetId);
  return (facet?.tags ?? []).map((tag) => ({ id: tag.tagId, name: tag.name }));
}

function selectedIds(row: FilterRow): number[] {
  return row.mode === 'author' ? row.authorIds : row.tagIds;
}

function filteredItemOptions(row: FilterRow): ItemOption[] {
  const query = row.itemQuery.trim().toLocaleLowerCase();
  const selected = new Set(selectedIds(row));
  return tagOptionsForRow(row).filter((option) => (
    !selected.has(option.id)
    && (query === '' || option.name.toLocaleLowerCase().includes(query))
  ));
}

function facetChoices(): ChoiceOption[] {
  const takenFacets = new Set<number>();
  let allTagsTaken = false;
  for (const row of rows.value) {
    if (row.mode === 'tag' && row.facetId === null) {
      allTagsTaken = true;
    } else if (row.mode === 'tag' && typeof row.facetId === 'number') {
      takenFacets.add(row.facetId);
    }
  }
  const choices: ChoiceOption[] = props.options.facets.map((facet) => ({
    key: `facet-${facet.facetId}`,
    label: facet.facetName,
    kind: 'tag',
    facetId: facet.facetId,
    disabled: takenFacets.has(facet.facetId),
  }));
  choices.push({
    key: 'all-tags',
    label: t('filter.allTags'),
    kind: 'tag',
    facetId: null,
    disabled: allTagsTaken,
  });
  return choices;
}

function filteredFacetChoices(query: string): ChoiceOption[] {
  const normalized = query.trim().toLocaleLowerCase();
  return facetChoices().filter((choice) => (
    normalized === '' || choice.label.toLocaleLowerCase().includes(normalized)
  ));
}

function emitFilters(): void {
  const conditions: FacetFilterCondition[] = rows.value
    .filter((row): row is FilterRow & { mode: 'tag'; facetId: number | null } => (
      row.mode === 'tag' && row.facetId !== undefined && row.tagIds.length > 0
    ))
    .map((row) => ({ facetId: row.facetId, tagIds: row.tagIds }));
  const authorIds = rows.value
    .filter((row) => row.mode === 'author')
    .flatMap((row) => row.authorIds);
  emit('update:modelValue', { conditions, authorIds, ...ratingFilters(), ...usageFilters() });
}

/**
 * What one rating dimension is called in a list.
 *
 * A name alone is not enough any more: the works summary carries the work dimensions' names, so the
 * same name appears once per class and means a different number each time. The class is named after
 * the dimension it describes, and a work's own dimension needs no label — inside a Gallery's filter
 * bar that is the unmarked case.
 */
function slotLabel(slot: { name: string; subjectKind?: 'entry' | 'producer' | 'author_self' | undefined }): string {
  if (slot.subjectKind === 'producer') return `${slot.name} · ${t('rating.worksSummary')}`;
  if (slot.subjectKind === 'author_self') return `${slot.name} · ${t('rating.authorSelf')}`;
  return slot.name;
}

function ratingFilters(): Pick<GalleryFacetFilters, 'ratingConditions' | 'ratingSort'> {
  const ratingConditions: RatingFilterCondition[] = ratingRows.value
    .filter((row): row is RatingRow & { slotId: number } => row.slotId !== undefined)
    .map((row) => ({
      slotId: row.slotId,
      operator: row.operator,
      stars: row.operator === 'unrated' ? null : row.stars,
    }));
  const ratingSort: RatingSort | null = sortSlotId.value === undefined
    ? null
    : {
      slotId: sortSlotId.value,
      direction: 'desc',
      // A work dimension always reads as "its own value, else its Authors' summary of the same
      // name". The flag is what the offline copy reads to sort the same way, so it is sent even
      // though the server applies the fallback regardless.
      applyAuthorRating: true,
    };
  return { ratingConditions, ratingSort };
}

// Rating rows and the rating sort emit on their own without rebuilding the
// tag rows, whose dropdown state lives in this component.
function emitRatingFilters(): void {
  emit('update:modelValue', { ...props.modelValue, ...ratingFilters() });
}

function addRatingRow(): void {
  // "Greater than three stars" is what a rating filter is usually for — "show me the ones I liked";
  // equality is the narrower question and is one step away.
  ratingRows.value.push({ slotId: undefined, operator: 'gt', stars: 3 });
  emitRatingFilters();
}

function removeRatingRow(index: number): void {
  ratingRows.value.splice(index, 1);
  emitRatingFilters();
}

function chooseRatingSlot(row: RatingRow, event: Event): void {
  const value = (event.target as HTMLSelectElement).value;
  row.slotId = value === '' ? undefined : Number(value);
  emitRatingFilters();
}

function chooseRatingOperator(row: RatingRow, event: Event): void {
  row.operator = (event.target as HTMLSelectElement).value as RatingRow['operator'];
  emitRatingFilters();
}

function chooseRatingStars(row: RatingRow, event: Event): void {
  row.stars = Number((event.target as HTMLSelectElement).value);
  emitRatingFilters();
}

function onRatingSortChange(event: Event): void {
  // One option per dimension, and no second mode to choose: the Author's summary is what a work
  // without its own value reads as, so "sort by this dimension" is the whole question.
  const value = (event.target as HTMLSelectElement).value;
  sortSlotId.value = value === '' ? undefined : Number(value);
  emitRatingFilters();
}

function onUsageSortChange(event: Event): void {
  usageSortField.value = (event.target as HTMLSelectElement).value;
  emitUsageFilters();
}

function usageFilters(): Pick<GalleryFacetFilters, 'usageConditions' | 'usageSort'> {
  const usageSort: UsageSort | null = usageSortField.value === ''
    ? null
    : { field: usageSortField.value as UsageSort['field'], direction: 'desc' };
  return { usageConditions: [], usageSort };
}

function emitUsageFilters(): void {
  emit('update:modelValue', { ...props.modelValue, ...usageFilters() });
}

function closeAllDropdowns(): void {
  for (const row of rows.value) {
    row.facetOpen = false;
    row.itemOpen = false;
  }
}

function addRow(): void {
  rows.value.push(freshRow());
}

function addAuthorRow(): void {
  if (!canAddAuthorRow()) return;
  const row: FilterRow = { ...freshRow(), mode: 'author', itemOpen: true };
  rows.value.push(row);
  const rowIndex = rows.value.length - 1;
  void nextTick(() => itemInputs.value[rowIndex]?.focus());
}

function removeRow(index: number): void {
  rows.value.splice(index, 1);
  if (rows.value.length === 0) {
    rows.value.push(freshRow());
  }
  closeAllDropdowns();
  filterError.value = null;
  emitFilters();
}

function chooseFacet(row: FilterRow, choice: ChoiceOption): void {
  if (choice.disabled) return;
  if (choice.kind === 'author') {
    row.mode = 'author';
    row.facetId = undefined;
    row.tagIds = [];
    row.facetQuery = '';
    row.facetOpen = false;
  } else {
    if (row.mode === 'author') row.authorIds = [];
    row.mode = 'tag';
    if (row.facetId === choice.facetId) return;
    row.facetId = choice.facetId;
    // Drop chosen tags that do not exist under the newly chosen Facet.
    const allowed = new Set(tagOptionsForRow(row).map((option) => option.id));
    row.tagIds = row.tagIds.filter((tagId) => allowed.has(tagId));
  }
  row.itemQuery = '';
  const rowIndex = rows.value.indexOf(row);
  row.itemOpen = true;
  void nextTick(() => {
    itemInputs.value[rowIndex]?.focus();
  });
  filterError.value = null;
  emitFilters();
}

function isTagTakenElsewhere(row: FilterRow, tagId: number): boolean {
  return rows.value.some((candidate) => (
    candidate !== row && candidate.mode === 'tag' && candidate.tagIds.includes(tagId)
  ));
}

function addItem(row: FilterRow, option: ItemOption): void {
  if (row.mode === 'tag') {
    if (isTagTakenElsewhere(row, option.id)) {
      showFilterError(t('filter.duplicateTag', { name: option.name }));
      return;
    }
    if (row.tagIds.includes(option.id)) return;
    row.tagIds.push(option.id);
  } else {
    if (row.authorIds.includes(option.id)) return;
    row.authorIds.push(option.id);
  }
  row.itemQuery = '';
  filterError.value = null;
  emitFilters();
}

function removeItem(row: FilterRow, id: number): void {
  if (row.mode === 'author') {
    row.authorIds = row.authorIds.filter((authorId) => authorId !== id);
  } else {
    row.tagIds = row.tagIds.filter((tagId) => tagId !== id);
  }
  filterError.value = null;
  emitFilters();
}

function chipName(row: FilterRow, id: number): string {
  const option = tagOptionsForRow(row).find((candidate) => candidate.id === id);
  return option?.name ?? String(id);
}

function clearAll(): void {
  rows.value = [freshRow()];
  ratingRows.value = [];
  usageSortField.value = '';
  sortSlotId.value = undefined;
  closeAllDropdowns();
  filterError.value = null;
  emitFilters();
}

function hasActiveFilters(): boolean {
  return props.modelValue.conditions.length > 0
    || props.modelValue.authorIds.length > 0
    || props.modelValue.ratingConditions.length > 0
    || props.modelValue.ratingSort !== null
    || props.modelValue.usageConditions.length > 0
    || props.modelValue.usageSort !== null;
}

function canAddRow(): boolean {
  return facetChoices().some((choice) => !choice.disabled);
}

function canAddAuthorRow(): boolean {
  return !props.hideAuthors
    && props.options.authors.length > 0
    && !rows.value.some((row) => row.mode === 'author');
}

function onBarPointerDown(event: PointerEvent): void {
  if (!(event.target as HTMLElement).closest('.filter-combobox')) {
    closeAllDropdowns();
  }
}
</script>

<template>
  <fieldset
    class="facet-filter-bar"
    data-testid="facet-filter-bar"
    :disabled="loading"
    :aria-busy="loading === true"
    @pointerdown="onBarPointerDown"
  >
    <div class="facet-filter-bar__head">
      <span class="facet-filter-bar__label" :role="loading ? 'status' : undefined">{{ t(loading ? 'gallery.loading' : 'filter.label') }}</span>
      <div class="facet-filter-bar__head-actions">
        <button
          class="filter-action mobile-filter-toggle"
          type="button"
          data-testid="mobile-filter-toggle"
          :aria-expanded="filterSurfaceOpen"
          aria-controls="mobile-filter-surface"
          @click="filterSurfaceOpen = !filterSurfaceOpen"
        >
          {{ t(filterSurfaceOpen ? 'filter.hide' : 'filter.show') }}
        </button>
        <button
          v-if="hasActiveFilters()"
          class="filter-action"
          type="button"
          data-testid="clear-facet-filters"
          @click="clearAll"
        >
          {{ t('filter.clearAll') }}
        </button>
      </div>
    </div>

    <div
      id="mobile-filter-surface"
      class="facet-filter-bar__body"
      :class="{ 'facet-filter-bar__body--open': filterSurfaceOpen }"
      data-testid="mobile-filter-surface"
    >
      <p v-if="filterError" class="filter-error" data-testid="filter-error" role="alert">
      {{ filterError }}
    </p>

    <div v-for="(row, rowIndex) in rows" :key="rowIndex" class="filter-row">
      <!-- The row's own controls wrap inside this box, so its × stays on the
           row's first line: a long Facet or tag name is ellipsised instead of
           pushing the button onto a line of its own. -->
      <div class="filter-row__content">
        <!-- Facet / dimension picker (combobox with free input). -->
        <div class="filter-combobox filter-combobox--facet">
          <button
            v-if="row.mode === 'tag' && row.facetId === undefined"
            class="facet-select-button"
            type="button"
            data-testid="facet-picker-button"
            @click="
              closeAllDropdowns();
              row.facetOpen = !row.facetOpen;
            "
          >
            <span class="facet-select-button__label">{{ t('filter.facetPlaceholder') }}</span>
            <span class="facet-select-button__caret" aria-hidden="true">▾</span>
          </button>
          <button
            v-else
            class="facet-select-button facet-select-button--chosen t3-library-text"
            type="button"
            data-testid="facet-picker-chosen"
            :title="rowHint(row)"
            @click="
              closeAllDropdowns();
              row.facetOpen = !row.facetOpen;
            "
          >
            <span class="facet-select-button__label">{{ rowLabel(row) }}</span>
            <span class="facet-select-button__caret" aria-hidden="true">▾</span>
          </button>
          <div v-if="row.facetOpen" class="filter-dropdown" data-testid="facet-dropdown">
            <input
              v-model="row.facetQuery"
              class="filter-input filter-dropdown__search"
              type="text"
              :placeholder="t('filter.facetSearchPlaceholder')"
            >
            <button
              v-for="choice in filteredFacetChoices(row.facetQuery)"
              :key="choice.key"
              class="filter-option"
              :class="{ 'filter-option--disabled': choice.disabled }"
              type="button"
              :disabled="choice.disabled"
              @click="chooseFacet(row, choice)"
            >
              <span class="filter-option__label t3-library-text">{{ choice.label }}</span>
              <span v-if="choice.disabled" class="filter-option__hint">{{ t('filter.alreadyUsed') }}</span>
            </button>
            <p v-if="filteredFacetChoices(row.facetQuery).length === 0" class="filter-dropdown__empty">
              {{ t('filter.noMatches') }}
            </p>
          </div>
        </div>

        <!-- Chosen tags/authors as removable chips. -->
        <span
          v-for="id in row.mode === 'author' ? row.authorIds : row.tagIds"
          :key="id"
          class="filter-tag-chip"
          data-testid="filter-tag-chip"
        >
          <span class="filter-tag-chip__name t3-library-text">{{ chipName(row, id) }}</span>
          <button
            class="filter-tag-chip__remove"
            type="button"
            :aria-label="t('filter.removeTag', { name: chipName(row, id) })"
            @click="removeItem(row, id)"
          >
            ×
          </button>
        </span>

        <!-- Item picker: tags of the chosen Facet, or Authors. -->
        <div
          v-if="row.mode === 'author' || (row.mode === 'tag' && row.facetId !== undefined)"
          class="filter-combobox filter-combobox--tags"
        >
          <input
            :ref="(element) => setItemInput(rowIndex, element)"
            v-model="row.itemQuery"
            class="filter-input filter-combobox__input"
            type="text"
            data-testid="tag-picker-input"
            :placeholder="row.mode === 'author' ? t('filter.authorPlaceholder') : t('filter.tagPlaceholder')"
            @focus="
              closeAllDropdowns();
              row.facetOpen = false;
              row.itemOpen = true;
            "
            @keydown.esc="row.itemOpen = false"
          >
          <div v-if="row.itemOpen" class="filter-dropdown" data-testid="tag-dropdown">
            <button
              v-for="option in filteredItemOptions(row)"
              :key="option.id"
              class="filter-option t3-library-text"
              type="button"
              @click="addItem(row, option)"
            >
              {{ option.name }}
            </button>
            <p v-if="filteredItemOptions(row).length === 0" class="filter-dropdown__empty">
              {{ t('filter.noMatches') }}
            </p>
          </div>
        </div>
      </div>

      <button
        class="filter-row__remove"
        type="button"
        :aria-label="t('filter.removeRow')"
        data-testid="remove-filter-row"
        @click="removeRow(rowIndex)"
      >
        ×
      </button>
    </div>

    <div v-for="(ratingRow, ratingIndex) in ratingRows" :key="`rating-${ratingIndex}`" class="filter-row">
      <div class="filter-row__content">
        <select
          class="filter-select filter-select--slot t3-library-text"
          data-testid="rating-slot-select"
          :value="ratingRow.slotId ?? ''"
          @change="chooseRatingSlot(ratingRow, $event)"
        >
          <option value="" disabled>{{ t('filter.ratingSlotPlaceholder') }}</option>
          <option v-for="slot in props.options.ratingSlots" :key="slot.id" :value="slot.id">
            {{ slotLabel(slot) }}
          </option>
        </select>
        <select
          class="filter-select filter-select--operator"
          data-testid="rating-operator-select"
          :value="ratingRow.operator"
          @change="chooseRatingOperator(ratingRow, $event)"
        >
          <option value="eq">{{ t('filter.ratingEquals') }}</option>
          <option value="gt">{{ t('filter.ratingGreaterThan') }}</option>
          <option value="lt">{{ t('filter.ratingLessThan') }}</option>
          <option value="unrated">{{ t('filter.ratingUnrated') }}</option>
        </select>
        <select
          v-if="ratingRow.operator !== 'unrated'"
          class="filter-select filter-select--stars"
          data-testid="rating-stars-select"
          :value="ratingRow.stars"
          @change="chooseRatingStars(ratingRow, $event)"
        >
          <option v-for="value in starValues" :key="value" :value="value">
            {{ t('filter.ratingStars', { stars: value }) }}
          </option>
        </select>
      </div>
      <button
        class="filter-row__remove"
        type="button"
        :aria-label="t('filter.removeRow')"
        data-testid="remove-rating-row"
        @click="removeRatingRow(ratingIndex)"
      >
        ×
      </button>
    </div>

    <div class="facet-filter-bar__actions">
      <div class="filter-add-actions">
        <button
          class="filter-action"
          type="button"
          data-testid="add-facet-filter"
          :disabled="!canAddRow()"
          @click="addRow"
        >
          + {{ t('filter.addFacet') }}
        </button>
        <button
          v-if="!props.hideAuthors"
          class="filter-action"
          type="button"
          data-testid="add-author-filter"
          :disabled="!canAddAuthorRow()"
          @click="addAuthorRow"
        >
          + {{ t('filter.authors') }}
        </button>
        <button
          v-if="loading || props.options.ratingSlots.length > 0"
          class="filter-action"
          type="button"
          data-testid="add-rating-filter"
          @click="addRatingRow"
        >
          + {{ t('filter.addRating') }}
        </button>
      </div>
      <div class="filter-sort-actions">
        <label class="rating-sort-control">
          <span class="filter-note">{{ t('filter.sortByUsage') }}</span>
          <select
            class="filter-select"
            data-testid="usage-sort-select"
            :value="usageSortField"
            @change="onUsageSortChange"
          >
            <option value="">{{ t('filter.sortNone') }}</option>
            <option value="views">{{ t('filter.usageViews') }} ↓</option>
            <option value="lastViewed">{{ t('filter.usageLastViewed') }} ↓</option>
            <option value="likes">{{ t('filter.usageLikes') }} ↓</option>
          </select>
        </label>
        <label v-if="loading || props.options.ratingSlots.length > 0" class="rating-sort-control">
          <span class="filter-note">{{ t('filter.sortByRating') }}</span>
          <select
            class="filter-select t3-library-text"
            data-testid="rating-sort-select"
            :value="sortSlotId === undefined ? '' : String(sortSlotId)"
            @change="onRatingSortChange"
          >
            <option value="">{{ t('filter.sortNone') }}</option>
            <option v-for="slot in props.options.ratingSlots" :key="slot.id" :value="String(slot.id)">
              {{ slotLabel(slot) }} ↓
            </option>
          </select>
        </label>
      </div>
    </div>
    </div>
  </fieldset>
</template>

<style scoped>
.facet-filter-bar {
  margin: 0;
  min-width: 0;
  display: grid;
  gap: 0.5rem;
  padding: 0.7rem 0.75rem;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-card);
  background: var(--surface);
}

.facet-filter-bar__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.facet-filter-bar__head-actions {
  display: flex;
  align-items: center;
  gap: 0.45rem;
}

.mobile-filter-toggle { display: none; }

.facet-filter-bar__body {
  display: grid;
  gap: 0.5rem;
}

.facet-filter-bar__label {
  color: var(--accent);
  font-size: 0.72rem;
  font-weight: 800;
  letter-spacing: 0.1em;
  text-transform: uppercase;
}

.facet-filter-bar__actions {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: end;
  gap: 0.75rem 1rem;
}

.filter-add-actions,
.filter-sort-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: end;
  gap: 0.5rem;
}

.filter-sort-actions {
  justify-content: flex-end;
}

.filter-note {
  margin: 0;
  color: var(--text-muted);
  font-size: 0.72rem;
}

.filter-error {
  margin: 0;
  padding: 0.35rem 0.55rem;
  border-radius: 0.5rem;
  color: #a12626;
  background: rgb(161 38 38 / calc(10% * var(--box-opacity, 1)));
  font-size: 0.8rem;
}

.filter-row {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 0.45rem;
}

/* A row's controls live in this box so they wrap among themselves while the
   row's × keeps its place at the row's right edge. */
.filter-row__content {
  display: flex;
  flex: 0 1 auto;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
  min-width: 0;
}

.filter-combobox {
  position: relative;
}

.filter-dropdown {
  position: absolute;
  z-index: 30;
  top: calc(100% + 0.3rem);
  left: 0;
  display: grid;
  gap: 0.1rem;
  min-width: 13rem;
  max-width: 22rem;
  max-height: 14rem;
  overflow-y: auto;
  padding: 0.3rem;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  background: var(--surface);
  box-shadow: var(--shadow-overlay);
}

.filter-dropdown__search {
  width: 100%;
  margin-bottom: 0.15rem;
}

.filter-dropdown__empty {
  margin: 0;
  padding: 0.35rem 0.55rem;
  color: var(--text-muted);
  font-size: 0.8rem;
}

.filter-option {
  display: flex;
  width: 100%;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.4rem 0.55rem;
  border: 0;
  border-radius: 0.45rem;
  color: var(--text-primary);
  background: transparent;
  font: inherit;
  font-size: 0.85rem;
  text-align: left;
  cursor: pointer;
}

.filter-option:hover,
.filter-option:focus-visible {
  background: var(--surface-hover);
  outline: none;
}

.filter-option:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: -2px;
}

.filter-option--disabled {
  color: var(--text-muted);
  cursor: default;
}

.filter-option--disabled:hover {
  background: transparent;
}

.filter-option__hint {
  color: var(--text-muted);
  font-size: 0.7rem;
}

.facet-select-button {
  display: inline-flex;
  min-height: var(--control-min-height);
  align-items: center;
  gap: 0.4rem;
  max-width: 100%;
  min-width: 0;
  padding: 0.35rem 0.7rem;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  color: var(--text-muted);
  background: var(--surface-muted);
  font: inherit;
  font-size: 0.85rem;
  font-weight: 600;
  cursor: pointer;
  transition: color var(--transition-duration) ease, background-color var(--transition-duration) ease, border-color var(--transition-duration) ease;
}

.facet-select-button:hover,
.facet-select-button:focus-visible {
  border-color: var(--border-strong);
  color: var(--text-primary);
  outline: none;
}

.facet-select-button:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 2px;
}

.facet-select-button--chosen {
  color: var(--text-primary);
  background: var(--tag-background);
  border-color: var(--tag-border);
}

/* A Facet or Section name is whatever the person named it, so the label gives
   way — shortened with an ellipsis — instead of widening the row; the caret
   stays with it. */
.facet-select-button__label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.facet-select-button__caret {
  flex: 0 0 auto;
}

.filter-combobox__input {
  min-width: 9rem;
}

.filter-input {
  min-height: var(--control-min-height);
  padding: 0.4rem 0.6rem;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  color: var(--text-primary);
  background: var(--surface-muted);
  font: inherit;
  font-size: 0.85rem;
}

.filter-input::placeholder {
  color: var(--text-muted);
}

.filter-select {
  min-height: var(--control-min-height);
  padding: 0.3rem 0.5rem;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-control);
  color: var(--text-primary);
  background: var(--surface-muted);
  font: inherit;
  font-size: 0.82rem;
}

.filter-input:focus,
.filter-select:focus-visible {
  outline: none;
  border-color: var(--accent);
}

.filter-select:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 2px;
}

.rating-sort-control {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
}

/* A native select sizes itself to its longest option, and rating dimensions are
   user-named, so the control is capped instead of letting the bar overflow. */
.rating-sort-control .filter-select {
  max-width: 11rem;
  text-overflow: ellipsis;
}

.filter-tag-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  max-width: 100%;
  min-width: 0;
  padding: 0.3rem 0.6rem;
  border: 1px solid var(--tag-border);
  border-radius: 0.6rem;
  color: var(--tag-text);
  background: var(--tag-background);
  font-size: 0.8rem;
  font-weight: 600;
}

.filter-tag-chip__name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.filter-tag-chip__remove {
  width: 1.1rem;
  height: 1.1rem;
  padding: 0;
  border: 0;
  border-radius: 50%;
  color: inherit;
  background: transparent;
  font: inherit;
  line-height: 1;
  cursor: pointer;
}

.filter-tag-chip__remove:hover,
.filter-tag-chip__remove:focus-visible {
  background: var(--tag-remove-hover);
  outline: none;
}

.filter-row__remove {
  flex: 0 0 auto;
  width: 1.6rem;
  height: 1.6rem;
  padding: 0;
  border: 0;
  border-radius: 50%;
  color: var(--text-muted);
  background: transparent;
  font: inherit;
  font-size: 1rem;
  line-height: 1;
  cursor: pointer;
}

.filter-row__remove:hover,
.filter-row__remove:focus-visible {
  color: var(--text-primary);
  background: var(--surface-muted);
  outline: none;
}

.filter-action {
  padding: 0.3rem 0.65rem;
  border: 1px solid var(--border-subtle);
  border-radius: 0.55rem;
  color: var(--text-muted);
  background: transparent;
  font: inherit;
  font-size: 0.8rem;
  cursor: pointer;
}

.filter-action:hover:not(:disabled),
.filter-action:focus-visible {
  border-color: var(--accent);
  color: var(--accent);
  outline: none;
}

.filter-action:disabled {
  opacity: 0.5;
  cursor: default;
}

@media (max-width: 64rem) {
  .facet-filter-bar__actions {
    grid-template-columns: 1fr;
  }

  .filter-sort-actions {
    justify-content: flex-start;
  }
}

@media (max-width: 44rem) {
  .facet-filter-bar { min-width: 0; padding: 0.65rem; overflow-x: clip; }
  /* The label sits on the toggle's own line, and the toggle keeps its width at
     the right edge instead of stretching across the whole row. */
  .facet-filter-bar__head { align-items: center; flex-wrap: wrap; }
  .facet-filter-bar__head-actions { flex: 0 0 auto; justify-content: flex-end; flex-wrap: wrap; }
  .facet-filter-bar__head-actions .filter-action { flex: 0 1 auto; }
  .mobile-filter-toggle { display: inline-flex; align-items: center; min-height: 44px; }
  .facet-filter-bar__body { display: none; }
  .facet-filter-bar__body--open { display: grid; }
  /* One line per row: the Facet or Author control shares the line with its
     picker rather than taking a row of its own. */
  .filter-row { align-items: flex-start; }
  .filter-row__content { flex: 1 1 auto; }
  .filter-combobox--facet { flex: 0 1 auto; min-width: 0; }
  .filter-combobox--tags { flex: 1 1 5rem; min-width: 0; }
  /* A rating row's three selects divide the line between them (a native select
     otherwise sizes itself to its longest option, which is what pushed the star
     picker onto a second line); the tighter padding leaves room for the labels
     next to each select's own arrow. */
  .filter-row .filter-select { flex: 1 1 0; width: auto; min-width: 0; padding: 0.3rem 0.35rem; font-size: 0.78rem; }
  .filter-row .filter-select--slot { flex-grow: 1.5; }
  .filter-combobox__input,
  .filter-input { width: 100%; min-width: 0; min-height: 44px; }
  .filter-select { min-height: 44px; }
  .filter-dropdown { width: min(22rem, calc(100vw - 3.2rem)); min-width: 0; max-width: 100%; }
  .facet-select-button,
  .filter-action { min-height: 44px; }
  .filter-row__remove { width: 44px; height: 44px; flex: 0 0 44px; }
  .filter-tag-chip__remove { width: 28px; height: 28px; }
  .filter-add-actions,
  .filter-sort-actions,
  .rating-sort-control { min-width: 0; width: 100%; }
  .rating-sort-control .filter-select { width: 100%; max-width: 100%; }
  .filter-add-actions .filter-action { flex: 1 1 auto; }
  .rating-sort-control { align-items: stretch; flex-direction: column; }
}
</style>
