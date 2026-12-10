<script lang="ts">
export function plainSide(): number {
  return 1;
}

export const plainValue = plainSide();
</script>

<script setup lang="ts">
function setupSide(): number {
  return 2;
}

const setupValue = setupSide();
void setupValue;
</script>
