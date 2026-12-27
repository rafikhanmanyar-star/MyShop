/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

declare const __APP_VERSION__: string;

interface ImportMetaEnv {
    readonly VITE_API_URL?: string;
    readonly VITE_GOOGLE_MAPS_API_KEY?: string;
    /** 'standalone' for the offline/LAN edition; default cloud. */
    readonly VITE_MYSHOP_EDITION?: string;
}

interface ImportMeta {
    readonly env: ImportMetaEnv;
}
