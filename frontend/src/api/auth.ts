import { kyInstance } from './client';

// API requests
export const loginRequest = async (credentials: {
  email: string;
  password: string;
}) => {
  try {
    await kyInstance.post('api/login', { json: credentials });
  } catch (error: any) {
    const errorMessage =
      (await error.response?.json().then((data: any) => data.message)) ||
      'Login failed';
    throw new Error(errorMessage);
  }
};

export const logoutRequest = () => kyInstance.post('api/logout');

export const logoutAllRequest = () => kyInstance.post('api/logout/all');

export const signupRequest = (userData: { email: string; password: string }) =>
  kyInstance.post('api/users', { json: userData });
