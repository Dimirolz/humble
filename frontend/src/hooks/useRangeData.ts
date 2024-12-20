import { InitialDataFunction, useQuery, UseQueryOptions } from '@tanstack/react-query';
import { useSearch } from '@tanstack/react-router';

export function useRangeData<T>(
  queryOptions: (from: string, to: string) => UseQueryOptions<T, Error, T, string[]> & {
    initialData?: InitialDataFunction<T>;
  },
): { data: T | undefined; isLoading: boolean; error: Error | null } {
  const { from, to } = useSearch({ from: '/' });
  const query = useQuery(queryOptions(from, to));
  const data = query.data;

  return {
    data: data as T | undefined,
    isLoading: query.isLoading,
    error: query.error,
  };
}
