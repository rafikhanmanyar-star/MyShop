/** Keep in sync with client/src/config/apiUrl.ts so API + image URLs resolve the same way. */
const API_PORT = 3001;

export function getApiBaseUrl(): string {
    const env = import.meta.env.VITE_API_URL as string | undefined;

    if (typeof window !== 'undefined') {
        const { protocol, hostname } = window.location;
        const isElectron = protocol === 'file:' || !hostname;
        const isDevServer = import.meta.env.DEV && !isElectron;

        // Dev: relative /api so Vite proxies /api and /uploads to the backend
        if (isDevServer) {
            return '/api';
        }

        if (env) {
            return env.endsWith('/api') ? env : env.replace(/\/?$/, '') + '/api';
        }

        if (isElectron) {
            return `http://localhost:${API_PORT}/api`;
        }

        return window.location.origin + "/api";
    }

    if (env) {
        return env.endsWith('/api') ? env : env.replace(/\/?$/, '') + '/api';
    }

    return `http://localhost:${API_PORT}/api`;
}
