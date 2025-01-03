import { apiClient } from '@/api/client'

// API requests
export const loginRequest = (credentials: {
  email: string
  password: string
}) => apiClient.post('api/login', { json: credentials })

export const logoutRequest = () => apiClient.post('api/logout')

export const logoutAllRequest = () => apiClient.post('api/logout/all')

export const signupRequest = (userData: { email: string; password: string }) =>
  apiClient.post('api/users', { json: userData })
