<script setup lang="ts">
import { childHelper } from './Child.vue';
import { double, greet } from './helper';

function run(name: string): string {
  return `${greet(name)}:${double(name.length)}:${childHelper(name)}`;
}

const label = run('vue');
</script>

<template>
  <div>{{ label }}</div>
  <button @click="run('click')">{{ run('label') }}</button>
</template>

<style scoped>
div {
  color: red;
}
</style>
