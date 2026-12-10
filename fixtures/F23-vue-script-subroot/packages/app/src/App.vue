<script setup lang="ts">
import Child from './Child.vue';
import { add } from './math';

const total = add(1, 2);
</script>

<template>
  <Child :value="total" />
</template>
