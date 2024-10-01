import { queryOptions, useMutation } from '@tanstack/react-query';
import { kyInstance } from './client';

// Types
type User = {
  id: number;
  username: string;
  // Add other user properties as needed
};

type LoginResponse = {
  token: string;
  refreshToken: string;
  user: User;
};

type RefreshResponse = {
  token: string;
};

// Queries and Mutations

export const useLogin = () => {
  return useMutation({
    mutationFn: async (credentials: { username: string; password: string }) => {
      return kyInstance.post('api/login', { json: credentials }).json<LoginResponse>();
    },
  });
};

export const useLogout = () => {
  return useMutation({
    mutationFn: async () => {
      return kyInstance.post('api/logout').json();
    },
  });
};

export const useRefreshToken = () => {
  return useMutation({
    mutationFn: async (refreshToken: string) => {
      return kyInstance.post('api/refresh', { json: { refreshToken } }).json<RefreshResponse>();
    },
  });
};

export const useCreateUser = () => {
  return useMutation({
    mutationFn: async (userData: { username: string; password: string }) => {
      return kyInstance.post('api/users', { json: userData }).json<User>();
    },
  });
};

export const fetchUsers = async () => {
  return kyInstance.get('api/users').json<User[]>();
};

export const usersQueryOptions = () => queryOptions({
  queryKey: ['users'],
  queryFn: fetchUsers,
});
