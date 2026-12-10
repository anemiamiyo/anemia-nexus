<script setup lang="ts">
import { childHelper } from './Child.vue';
import { add as plus, format } from './math';
import { useCounter } from './composables/useCounter';

function local(): number {
  return plus(1, 2);
}

function run(): void {
  local();
  childHelper(3);
  missingFunction();
  const { increment } = useCounter();
  increment();
  void format(4);
}

run();
</script>

<template>
  <button @click="run">{{ format(1) }}</button>
  <button @click="run()">{{ format(2) }}</button>
</template>
