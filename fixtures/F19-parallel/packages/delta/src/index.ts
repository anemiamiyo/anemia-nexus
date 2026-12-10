export interface DeltaRecord {
  id: string;
  value: number;
}

export function makeDelta(id: string): DeltaRecord {
  return { id, value: id.length };
}

export function readDelta(record: DeltaRecord): string {
  return record.id + String(record.value);
}
