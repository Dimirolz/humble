import { apiClient } from '@/api/client'

export interface Website {
  id: number
  name: string
  url: string
}

export interface CreateWebsitePayload {
  name: string
  url: string
}

export const createWebsite = async (
  data: CreateWebsitePayload
): Promise<Website> => {
  return apiClient.post('websites', { json: data }).json()
}

export const getWebsites = async (): Promise<Website[]> => {
  return apiClient.get('websites').json()
}
