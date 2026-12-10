export interface AlphaRecord {
  id: string;
  value: number;
}

export function makeAlpha(id: string): AlphaRecord {
  return { id, value: id.length };
}

export function readAlpha(record: AlphaRecord): string {
  return record.id + String(record.value);
}
