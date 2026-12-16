FROM node:22-bookworm-slim AS build
ENV NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=2048
WORKDIR /web
COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY verify-export.mjs next.config.mjs postcss.config.mjs tailwind.config.ts tsconfig.json ./
COPY app/ ./app/
COPY lib/ ./lib/
COPY components/ ./components/
COPY public/manifest.json public/sw.js public/logo-brand.png public/favicon.ico public/favicon-16x16.png public/favicon-32x32.png public/android-chrome-192x192.png public/android-chrome-512x512.png public/apple-touch-icon.png ./public/
COPY public/icons/icon.svg ./public/icons/
COPY public/images/grocery-basket.svg ./public/images/
RUN npm run build && node verify-export.mjs
FROM nginx:stable-alpine
COPY obo-site.conf /etc/nginx/conf.d/default.conf
COPY --from=build /web/out/ /srv/obo/
RUN nginx -t
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=4s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1:8080/ || exit 1
