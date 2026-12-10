export interface BetaRecord {
  id: string;
  value: number;
}

export function makeBeta(id: string): BetaRecord {
  return { id, value: id.length };
}

export function readBeta(record: BetaRecord): string {
  return record.id + String(record.value);
}
