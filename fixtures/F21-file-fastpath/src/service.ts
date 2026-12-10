import { Calculator, LABEL, pointOf, scale, sum } from './core';

export function compute(a: number, b: number): number {
  const calc = new Calculator();
  calc.add(sum(a, b));
  const scaled = scale(a, b);
  const point = pointOf(scaled, a);
  return calc.add(point.x) + LABEL.length;
}
