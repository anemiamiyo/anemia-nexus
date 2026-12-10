export function useCounter(): { increment: () => void } {
  let count = 0;
  function increment(): void {
    count += 1;
  }
  return { increment };
}
