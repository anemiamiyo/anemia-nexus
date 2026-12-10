<script lang="ts">
export function childHelper(value: number): number {
  return value + 1;
}
</script>

<template>
  <span>{{ childHelper(1) }}</span>
</template>
