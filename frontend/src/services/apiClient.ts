import axios, { type AxiosInstance, AxiosError, type InternalAxiosRequestConfig } from 'axios';

import { API_BASE_URL } from '../config';

type RetriableRequest = InternalAxiosRequestConfig & { _retried?: boolean };

class ApiClient {
    private client: AxiosInstance;
    // One refresh shared by every request that hits a 401 at the same time.
    private refreshing: Promise<string> | null = null;

    constructor() {
        this.client = axios.create({
            baseURL: API_BASE_URL,
            headers: {
                'Content-Type': 'application/json',
            },
            timeout: 30000,
        });

        this.setupInterceptors();
    }

    private setupInterceptors() {
        // Request interceptor - add auth token
        this.client.interceptors.request.use(
            (config: InternalAxiosRequestConfig) => {
                const token = localStorage.getItem('accessToken');
                if (token && config.headers) {
                    config.headers.Authorization = `Bearer ${token}`;
                }
                return config;
            },
            (error) => Promise.reject(error)
        );

        // Response interceptor - handle errors
        this.client.interceptors.response.use(
            (response) => response,
            async (error: AxiosError) => {
                const originalUrl = error.config?.url || '';

                // Skip 401 handling for auth endpoints (login, register, etc.)
                // These are expected to return 401 for invalid credentials
                const isAuthEndpoint = originalUrl.includes('/auth/');

                const config = error.config as RetriableRequest | undefined;

                // Retry each request at most once, so a token the server keeps
                // rejecting cannot cause an endless refresh loop.
                if (error.response?.status === 401 && !isAuthEndpoint && config && !config._retried) {
                    if (!localStorage.getItem('refreshToken')) {
                        this.redirectToLogin();
                        return Promise.reject(error);
                    }
                    try {
                        const accessToken = await this.refreshAccessToken();
                        config._retried = true;
                        config.headers.Authorization = `Bearer ${accessToken}`;
                        return this.client.request(config);
                    } catch {
                        localStorage.removeItem('accessToken');
                        localStorage.removeItem('refreshToken');
                        this.redirectToLogin();
                    }
                }
                return Promise.reject(error);
            }
        );
    }

    /** Refresh the access token, joining a refresh that is already running. */
    private refreshAccessToken(): Promise<string> {
        if (!this.refreshing) {
            this.refreshing = (async () => {
                const refreshToken = localStorage.getItem('refreshToken');
                const response = await axios.post(`${API_BASE_URL}/auth/refresh`, { refreshToken });
                const { accessToken, refreshToken: newRefreshToken } = response.data.tokens;
                localStorage.setItem('accessToken', accessToken);
                if (newRefreshToken) {
                    localStorage.setItem('refreshToken', newRefreshToken);
                }
                return accessToken as string;
            })().finally(() => {
                this.refreshing = null;
            });
        }
        return this.refreshing;
    }

    private redirectToLogin() {
        if (window.location.pathname !== '/login') {
            window.location.href = '/login';
        }
    }

    public getInstance(): AxiosInstance {
        return this.client;
    }

    // Convenience methods
    async get<T>(url: string, config = {}) {
        const response = await this.client.get<T>(url, config);
        return response.data;
    }

    async post<T>(url: string, data?: unknown, config: { timeout?: number } & Record<string, unknown> = {}) {
        // Use longer timeout for analysis endpoints (5 minutes)
        const timeout = url.includes('/analysis/') ? 300000 : config.timeout;
        const response = await this.client.post<T>(url, data, { ...config, timeout });
        return response.data;
    }

    async put<T>(url: string, data?: unknown, config = {}) {
        const response = await this.client.put<T>(url, data, config);
        return response.data;
    }

    async patch<T>(url: string, data?: unknown, config = {}) {
        const response = await this.client.patch<T>(url, data, config);
        return response.data;
    }

    async delete<T>(url: string, config = {}) {
        const response = await this.client.delete<T>(url, config);
        return response.data;
    }
}

export { ApiClient };
export const apiClient = new ApiClient();
export default apiClient.getInstance();
