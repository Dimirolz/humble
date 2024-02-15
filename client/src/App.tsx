import { createResource } from 'solid-js'

function App() {
  const [data] = createResource(() => fetch('http://127.0.0.1:4000/json').then(response => response.json()))


  return (
    <>
      <h1>Simple CORS check</h1>
      <div>
        {data()?.join(' - ')}
      </div>
    </>
  )
}

export default App
