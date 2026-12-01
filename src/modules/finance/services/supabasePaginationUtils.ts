export const DEFAULT_SUPABASE_PAGE_SIZE = 1000;
export const DEFAULT_IN_CHUNK_SIZE = 200;

export interface SupabasePageResult<T> {
  data: T[] | null;
  error: { code?: string; message?: string } | null;
}

/**
 * Fetches all pages from a deterministic, ordered Supabase query beyond the 1,000-row cap.
 * Deduplicates by `id` (when present) to guard against offset shifts during concurrent writes.
 */
export async function fetchAllPaginated<T>(
  fetchPage: (from: number, to: number) => PromiseLike<SupabasePageResult<T>>,
  pageSize: number = DEFAULT_SUPABASE_PAGE_SIZE
): Promise<T[]> {
  const results: T[] = [];
  const seenIds = new Set<string>();
  let from = 0;

  while (true) {
    const to = from + pageSize - 1;
    const { data, error } = await fetchPage(from, to);

    if (error) {
      throw error;
    }

    if (!data || data.length === 0) {
      break;
    }

    for (const row of data) {
      const idVal =
        row && typeof row === 'object' && 'id' in row
          ? (row as { id?: unknown }).id
          : undefined;
      if (idVal !== undefined && idVal !== null) {
        const key = String(idVal);
        if (seenIds.has(key)) continue;
        seenIds.add(key);
      }
      results.push(row);
    }

    if (data.length < pageSize) {
      break;
    }

    from += pageSize;
  }

  return results;
}

/**
 * Fetches rows for large `.in(...)` filters in safe ID chunks, paginating within each chunk.
 */
export async function fetchInChunks<T, IdType>(
  ids: IdType[],
  chunkSize: number = DEFAULT_IN_CHUNK_SIZE,
  fetchChunkPage: (chunkIds: IdType[], from: number, to: number) => PromiseLike<SupabasePageResult<T>>,
  pageSize: number = DEFAULT_SUPABASE_PAGE_SIZE
): Promise<T[]> {
  if (ids.length === 0) return [];

  const allRows: T[] = [];
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunkIds = ids.slice(i, i + chunkSize);
    const chunkRows = await fetchAllPaginated(
      (from, to) => fetchChunkPage(chunkIds, from, to),
      pageSize
    );
    allRows.push(...chunkRows);
  }

  return allRows;
}
