<script setup lang="ts">
function childHelper(value: string): string {
  return value.toUpperCase();
}

defineExpose({ childHelper });
</script>

<template>
  <span>{{ childHelper('child') }}</span>
</template>
