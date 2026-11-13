// the part of hyparquet-writer's API humble uses (src/core/raw.ts)
export function parquetWriteBuffer(o: {
  columnData: { name: string; data: unknown[] | ArrayLike<unknown>; type?: string; nullable?: boolean; encoding?: string }[];
  schema?: Record<string, unknown>[];
  codec?: string;
  statistics?: boolean;
  rowGroupSize?: number | number[];
  kvMetadata?: { key: string; value?: string }[];
  createdBy?: string;
}): ArrayBuffer;
