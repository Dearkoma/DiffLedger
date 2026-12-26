export type InventoryKind = 'string' | 'number' | 'boolean' | 'null' | 'array' | 'object' | 'empty-array' | 'empty-object';

export type InventoryEntry = {
  pointer: string;
  kinds: InventoryKind[];
  presentIn: number;
  totalRecords: number;
};

export type JsonInventory = {
  records: Record<string, unknown>[];
  entries: Map<string, InventoryEntry>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function escapePointer(part: string): string {
  return part.replaceAll('~', '~0').replaceAll('/', '~1');
}

function kindOf(value: unknown): InventoryKind {
  if (value === null) return 'null';
  if (Array.isArray(value)) return value.length === 0 ? 'empty-array' : 'array';
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length === 0 ? 'empty-object' : 'object';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  throw new TypeError(`unsupported JSON value: ${typeof value}`);
}

function collect(record: Record<string, unknown>, base: string, visit: (pointer: string, kind: InventoryKind) => void): void {
  for (const [key, value] of Object.entries(record)) {
    const pointer = `${base}/${escapePointer(key)}`;
    const kind = kindOf(value);
    if (kind === 'object') collect(value as Record<string, unknown>, pointer, visit);
    else visit(pointer, kind);
  }
}

export function getPointer(record: Record<string, unknown>, pointer: string): unknown {
  if (!pointer.startsWith('/')) throw new TypeError(`invalid JSON pointer: ${pointer}`);
  let current: unknown = record;
  for (const raw of pointer.slice(1).split('/')) {
    const part = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(current)) current = current[Number(part)];
    else if (isRecord(current)) current = current[part];
    else return undefined;
  }
  return current;
}

export function inventoryRecords(recordsInput: Record<string, unknown>[]): JsonInventory {
  const records = recordsInput;
  const entries = new Map<string, InventoryEntry>();
  for (const record of records) {
    const seen = new Set<string>();
    collect(record, '', (pointer, kind) => {
      const entry = entries.get(pointer) ?? { pointer, kinds: [], presentIn: 0, totalRecords: records.length };
      if (!entry.kinds.includes(kind)) entry.kinds.push(kind);
      if (!seen.has(pointer)) {
        entry.presentIn += 1;
        seen.add(pointer);
      }
      entries.set(pointer, entry);
    });
  }
  return { records, entries };
}

export function inventoryJson(text: string): JsonInventory {
  const parsed = JSON.parse(text) as unknown;
  if (Array.isArray(parsed)) {
    if (parsed.some((item) => !isRecord(item))) throw new TypeError('JSON to CSV expects an array of objects');
    return inventoryRecords(parsed as Record<string, unknown>[]);
  }
  if (isRecord(parsed)) return inventoryRecords([parsed]);
  throw new TypeError('JSON to CSV expects an object or array of objects');
}
