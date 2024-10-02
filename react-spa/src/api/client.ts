import ky from 'ky';
import { refreshTokenRequest } from './auth';

export const kyInstance = ky.create({
  prefixUrl: import.meta.env.DEV ? 'http://localhost:8080' : '/',
  hooks: {
    afterResponse: [
      async (request, options, response) => {
        if (response.status === 401) {
          // Clear tokens and redirect to login
          localStorage.removeItem('accessToken');
          localStorage.removeItem('refreshToken');
          window.location.href = '/login';
        }
        return response;
      },
    ],
  },
});

const parseToken = (token: string) => {
  const [_header, payload, _signature] = token.split('.');
  const decodedPayload = atob(payload);
  return JSON.parse(decodedPayload);
};

let refreshTokenPromise: Promise<{
  accessToken: string;
  refreshToken: string;
}> | null = null;

export const apiClient = kyInstance.extend({
  hooks: {
    beforeRequest: [
      async (request) => {
        const accessToken = localStorage.getItem('accessToken');
        if (!accessToken) {
          window.location.href = '/login';
          return;
        }

        const tokenData = parseToken(accessToken);
        const expiresAt = tokenData.exp * 1000; // Convert to milliseconds
        const currentTime = Date.now();

        if (expiresAt < currentTime + 5 * 60 * 1000) {
          // 5 minutes before expiration
          const refreshToken = localStorage.getItem('refreshToken');
          if (!refreshToken) {
            window.location.href = '/login';
            return;
          }

          if (!refreshTokenPromise) {
            refreshTokenPromise = refreshTokenRequest(refreshToken);
          }

          try {
            const { accessToken: newToken, refreshToken: newRefreshToken } =
              await refreshTokenPromise;
            localStorage.setItem('accessToken', newToken);
            localStorage.setItem('refreshToken', newRefreshToken);
            request.headers.set('Authorization', `Bearer ${newToken}`);
          } catch (error) {
            console.error('Failed to refresh token:', error);
            window.location.href = '/login';
            return;
          } finally {
            refreshTokenPromise = null;
          }
        } else {
          request.headers.set('Authorization', `Bearer ${accessToken}`);
        }
      },
    ],
  },
});
