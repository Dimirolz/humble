import { queryOptions } from '@tanstack/react-query';
import ky from 'ky';

type PostType = {
  id: string;
  title: string;
  body: string;
};

export const fetchPosts = async () => {
  console.info('Fetching posts...');
  await new Promise((r) => setTimeout(r, 500));
  return ky
    .get<Array<PostType>>('https://jsonplaceholder.typicode.com/posts')
    .json();
};

export const postsQueryOptions = queryOptions({
  queryKey: ['posts'],
  queryFn: () => fetchPosts(),
})
