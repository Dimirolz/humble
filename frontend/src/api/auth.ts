import { apiClient } from './client';

// API requests
export const loginRequest = async (credentials: {
  email: string;
  password: string;
}) => {
  try {
    await apiClient.post('api/login', { json: credentials });
  } catch (error: any) {
    const errorMessage =
      (await error.response?.json().then((data: any) => data.message)) ||
      'Login failed';
    throw new Error(errorMessage);
  }
};

export const logoutRequest = () => apiClient.post('api/logout');

export const logoutAllRequest = () => apiClient.post('api/logout/all');

export const signupRequest = (userData: { email: string; password: string }) =>
  apiClient.post('api/users', { json: userData });
