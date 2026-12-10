export interface GammaRecord {
  id: string;
  value: number;
}

export function makeGamma(id: string): GammaRecord {
  return { id, value: id.length };
}

export function readGamma(record: GammaRecord): string {
  return record.id + String(record.value);
}
