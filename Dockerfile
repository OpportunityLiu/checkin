FROM node:24-bookworm-slim AS deps
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm install -g pnpm@12.29.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

FROM deps AS browser
ENV CLOAKBROWSER_CACHE_DIR=/opt/cloakbrowser CLOAKBROWSER_AUTO_UPDATE=false
RUN node --input-type=module -e "import { ensureBinary } from 'cloakbrowser'; console.log(await ensureBinary())"
COPY scripts/devtools ./scripts/devtools
RUN --network=none node scripts/devtools/prepare.mjs

FROM deps AS build
COPY . .
RUN pnpm build:web && rm -rf .next/cache

FROM deps AS prod-deps
RUN CI=1 pnpm install --prod --offline --frozen-lockfile

FROM node:24-bookworm-slim AS runtime-base
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates fonts-noto-cjk tini xvfb xauth libasound2 libatk-bridge2.0-0 libatk1.0-0 \
    libcairo2 libcups2 libdbus-1-3 libexpat1 libgbm1 libglib2.0-0 libnspr4 libnss3 \
    libpango-1.0-0 libudev1 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 \
    libxfixes3 libxkbcommon0 libxrandr2 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN install -d -m 700 -o node -g node /data
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 CHECKIN_DATA_DIR=/data TZ=Asia/Shanghai LOCALE=zh-CN \
    CLOAKBROWSER_CACHE_DIR=/opt/cloakbrowser CLOAKBROWSER_AUTO_UPDATE=false
USER node

FROM runtime-base AS runtime
COPY --from=browser /opt/cloakbrowser /opt/cloakbrowser
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/.next ./.next
COPY --from=build /app/public ./public
COPY --from=browser /app/public/devtools ./public/devtools
COPY lib ./lib
COPY worker ./worker
COPY scripts/start.mjs scripts/server.ts ./scripts/
COPY --chmod=755 scripts/entrypoint.sh ./scripts/
COPY package.json tsconfig.json ./
EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini","--","/app/scripts/entrypoint.sh"]
CMD ["all"]
