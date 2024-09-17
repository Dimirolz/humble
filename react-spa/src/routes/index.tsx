import { createFileRoute } from '@tanstack/react-router';
import { postsQueryOptions } from '../api/posts';
import { useSuspenseQuery } from '@tanstack/react-query';

export const Route = createFileRoute('/')({
  component: Index,
  loader: ({ context: { queryClient } }) => {
    return queryClient.ensureQueryData(postsQueryOptions);
  },
});

function Index() {
  const postsQuery = useSuspenseQuery(postsQueryOptions)

  const posts = postsQuery.data
  return (
    <div className="p-2 h-full bg-black text-white">
      <h3 className="text-2xl font-bold">Welcome Home!</h3>
      <div className="flex flex-col gap-2">
        {posts.map((post) => (
          <div key={post.id}>{post.title}</div>
        ))}
      </div>
    </div>
  );
}
