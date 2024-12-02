import { kyInstance } from './client';

type TokenResponse = {
  accessToken: string;
  refreshToken: string;
};

// API requests
export const loginRequest = async (credentials: {
  email: string;
  password: string;
}) => {
  try {
    return await kyInstance
      .post('api/login', { json: credentials })
      .json<TokenResponse>();
  } catch (error: any) {
    const errorMessage =
      (await error.response?.json().then((data: any) => data.message)) ||
      'Login failed';
    console.log(errorMessage)
    throw new Error(errorMessage);
  }
};

export const logoutRequest = () => kyInstance.post('api/logout').json();

export const refreshTokenRequest = (refreshToken: string) =>
  kyInstance
    .post('api/refresh', { json: { refreshToken } })
    .json<TokenResponse>();

export const signupRequest = (userData: { email: string; password: string }) =>
  kyInstance.post('api/users', { json: userData }).json<TokenResponse>();
