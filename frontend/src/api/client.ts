import ky from 'ky';

const redirectToLogin = () => window.location.href = '/login';

export const kyInstance = ky.create({
  prefixUrl: import.meta.env.DEV ? 'http://localhost:8080' : '/',
  credentials: 'include',
  hooks: {
    afterResponse: [
      async (_request, _options, response) => {
        if (response.status === 401) {
          redirectToLogin();
        }
        return response;
      },
    ],
  },
});

export const apiClient = kyInstance;
