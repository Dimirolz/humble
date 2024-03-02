import { useQuery } from '@tanstack/react-query';
import { createLazyFileRoute } from '@tanstack/react-router';
import ky from 'ky';

export const Route = createLazyFileRoute('/')({
  component: Index,
})

const getHello = async () => {
  const response = await ky.get('/api/hello').json<{hello: string}>();
  return response.hello;
}

function Index() {
  const {data} = useQuery({queryKey: ['hello'], queryFn: getHello})

  return (
    <div className="p-2">
      <h3>Welcome Home!</h3>
      <p>{data}</p>
    </div>
  )
}