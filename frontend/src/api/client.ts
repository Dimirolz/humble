import ky from 'ky';
import { refreshTokenRequest } from './auth';

const AUTH_STORAGE = {
  getAccessToken: () => localStorage.getItem('accessToken'),
  getRefreshToken: () => localStorage.getItem('refreshToken'),
  setTokens: (accessToken: string, refreshToken: string) => {
    localStorage.setItem('accessToken', accessToken);
    localStorage.setItem('refreshToken', refreshToken);
  },
  clearTokens: () => {
    localStorage.removeItem('accessToken');
    localStorage.removeItem('refreshToken');
  }
};

const redirectToLogin = () => window.location.href = '/login';

const isTokenExpiringSoon = (token: string): boolean => {
  const tokenData = parseToken(token);
  const expiresAt = tokenData.exp * 1000;
  return Date.now() + 5 * 60 * 1000 > expiresAt; // 5 minutes before expiration
};

export const kyInstance = ky.create({
  prefixUrl: import.meta.env.DEV ? 'http://localhost:8080' : '/',
  hooks: {
    afterResponse: [
      async (_request, _options, response) => {
        if (response.status === 401) {
          AUTH_STORAGE.clearTokens();
          redirectToLogin();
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
        const accessToken = AUTH_STORAGE.getAccessToken();
        if (!accessToken) {
          redirectToLogin();
          return;
        }

        if (isTokenExpiringSoon(accessToken)) {
          const refreshToken = AUTH_STORAGE.getRefreshToken();
          if (!refreshToken) {
            redirectToLogin();
            return;
          }

          if (!refreshTokenPromise) {
            refreshTokenPromise = refreshTokenRequest(refreshToken);
          }

          try {
            const { accessToken: newToken, refreshToken: newRefreshToken } = await refreshTokenPromise;
            AUTH_STORAGE.setTokens(newToken, newRefreshToken);
            request.headers.set('Authorization', `Bearer ${newToken}`);
          } catch (error) {
            console.error('Failed to refresh token:', error);
            redirectToLogin();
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
