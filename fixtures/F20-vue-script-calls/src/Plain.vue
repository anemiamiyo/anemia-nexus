<script lang="ts">
import { add } from './math';

export function runPlain(): number {
  return add(10, 20);
}

export const total = add(1, 1);
</script>
