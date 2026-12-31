FROM node:24-bookworm-slim AS deps
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm install -g pnpm@12.29.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Revalidate npm's dist-tag even on cached builds. Share this one resolution
# between type checking and production dependencies, keeping other packages locked.
ADD https://registry.npmjs.org/cloakbrowser/latest /tmp/cloakbrowser.json
RUN pnpm update --lockfile-only --latest cloakbrowser \
    && pnpm install --frozen-lockfile \
    && node -e "const v=require('./node_modules/cloakbrowser/package.json').version; require('node:assert').strictEqual(v,require('/tmp/cloakbrowser.json').version); console.log('CloakBrowser SDK',v)"

FROM deps AS build
COPY . .
COPY --from=deps /app/pnpm-lock.yaml ./
RUN pnpm build && rm -rf .next/cache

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
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 CHECKIN_DATA_DIR=/data TZ=Asia/Shanghai LOCALE=zh-CN
USER node

FROM runtime-base AS runtime
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/.next ./.next
COPY --from=build /app/public ./public
COPY lib ./lib
COPY worker ./worker
COPY scripts/start.mjs scripts/server.ts ./scripts/
COPY --chmod=755 scripts/entrypoint.sh ./scripts/
COPY package.json tsconfig.json ./
EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini","--","/app/scripts/entrypoint.sh"]
CMD ["all"]
