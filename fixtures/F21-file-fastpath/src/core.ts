export interface Point {
  x: number;
  y: number;
}

export class Calculator {
  private total = 0;

  add(value: number): number {
    this.total += value;
    return this.total;
  }
}

export function sum(a: number, b: number): number {
  return a + b;
}

export const scale = (value: number, factor: number): number => value * factor;

export const LABEL = 'fastpath';

export function pointOf(x: number, y: number): Point {
  return { x, y };
}
