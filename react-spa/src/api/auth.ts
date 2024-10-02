import { kyInstance } from './client';

type TokenResponse = {
  accessToken: string;
  refreshToken: string;
};


// API requests
export const loginRequest = (credentials: { email: string; password: string }) =>
  kyInstance.post('api/login', { json: credentials }).json<TokenResponse>();

export const logoutRequest = () =>
  kyInstance.post('api/logout').json();

export const refreshTokenRequest = (refreshToken: string) =>
  kyInstance.post('api/refresh', { json: { refreshToken } }).json<TokenResponse>();

export const signupRequest = (userData: { email: string; password: string }) =>
  kyInstance.post('api/users', { json: userData }).json<TokenResponse>();
