import ky from 'ky'

const redirectToLogin = () => (window.location.href = '/login')

export const kyInstance = ky.create({
  prefixUrl: import.meta.env.DEV ? 'http://localhost:8080' : '/',
  credentials: 'include',
  hooks: {
    afterResponse: [
      async (_request, _options, response) => {
        if (response.status === 401) {
          redirectToLogin()
        }
        return response
      },
      async (_request, _options, response) => {
        if (!response.ok) {
          const error = new Error()
          try {
            const data = (await response.json()) as { message: string }
            error.message = data.message || 'An unexpected error occurred'
          } catch {
            error.message = 'An unexpected error occurred'
          }
          throw error
        }
      },
    ],
  },
})

export const apiClient = kyInstance
