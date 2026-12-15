<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { useI18n } from '../i18n.js';
import { checkSoftwareUpdate, isAndroidUpdate, openAndroidUpdate, runDesktopUpdate, softwareUpdate } from '../software-update.js';

defineProps<{ pendingWork?: number }>();
const { t } = useI18n();
const state = softwareUpdate;
const busy = computed(() => state.value && ['checking', 'downloading', 'installing'].includes(state.value.phase));
const percent = computed(() => state.value?.bytes ? Math.floor(state.value.received * 100 / state.value.bytes) : 0);
const size = computed(() => state.value ? (state.value.bytes / 1024 / 1024).toFixed(1) + ' MiB' : '');
onMounted(() => { void checkSoftwareUpdate(); });
</script>

<template>
  <div v-if="state" class="software-update" data-testid="software-update">
    <h4>{{ t('updates.title') }}</h4>
    <p>{{ t('updates.current', { version: state.current }) }}</p>
    <p v-if="state.available">{{ t('updates.available', { version: state.available, size }) }}</p>
    <p v-else-if="state.checkedAt && state.phase === 'idle'">{{ t('updates.currentLatest') }}</p>
    <p v-if="state.phase === 'checking'" role="status">{{ t('updates.checking') }}</p>
    <p v-if="state.phase === 'installing'" role="status">{{ t('updates.installing') }}</p>
    <p v-if="state.phase === 'failed'" role="status">
      {{ t('updates.failed') }} <span v-if="state.message">{{ state.message }}</span>
    </p>
    <p v-if="state.available && isAndroidUpdate">{{ t('updates.androidHint') }}</p>
    <p v-if="state.phase === 'ready'">{{ t('updates.desktopHint') }}</p>
    <p v-if="(pendingWork ?? 0) > 0 && state.available">{{ t('updates.pending') }}</p>
    <progress v-if="state.phase === 'downloading'" :value="percent" max="100" :aria-label="t('updates.downloading')" />
    <div class="update-actions">
      <button type="button" class="secondary-button" :disabled="busy || state.phase === 'ready'" @click="checkSoftwareUpdate(true)">
        {{ t('updates.check') }}
      </button>
      <button v-if="state.available && isAndroidUpdate" type="button" class="secondary-button"
        :disabled="busy || (pendingWork ?? 0) > 0" @click="openAndroidUpdate">
        {{ t('updates.apk') }}
      </button>
      <button v-else-if="state.phase === 'ready'" type="button" class="secondary-button"
        :disabled="(pendingWork ?? 0) > 0" @click="runDesktopUpdate('apply')">
        {{ t('updates.apply') }}
      </button>
      <button v-else-if="state.available && !busy" type="button" class="secondary-button" @click="runDesktopUpdate('download')">
        {{ t(state.package === 'small' ? 'updates.small' : 'updates.download') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.software-update { display: grid; gap: .5rem; padding-block: 1rem; }
.software-update h4, .software-update p { margin: 0; }
.update-actions { display: flex; flex-wrap: wrap; gap: .5rem; }
.software-update progress { width: min(100%, 25rem); }
</style>
