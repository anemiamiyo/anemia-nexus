<script lang="ts">
export function save(): void {}

export function renderLabel(value: number): string {
  return String(value);
}
</script>

<template>
  <button @click="save()">{{ renderLabel(1) }}</button>
  <button @click="save">plain handler</button>
</template>
