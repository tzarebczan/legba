# Build with a locally built, reviewed kernel/kernel-images headless image.
ARG KERNEL_IMAGE=legba-bench-kernel:b34de23
FROM ${KERNEL_IMAGE} AS browser
FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates fonts-liberation fonts-noto-color-emoji libasound2 libatk-bridge2.0-0 \
    libatk1.0-0 libcairo2 libcups2 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 \
    libgtk-3-0 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 \
    libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 util-linux \
    && rm -rf /var/lib/apt/lists/*
COPY --from=browser /opt/chrome-for-testing /opt/chrome-for-testing
COPY --from=browser /usr/share/doc/kernel/THIRD-PARTY-NOTICES.txt /usr/share/doc/kernel/THIRD-PARTY-NOTICES.txt
ENV HOME=/home/node LEGBA_CHROMIUM_PATH=/opt/chrome-for-testing/chromium
WORKDIR /srv/legba
COPY package.json package-lock.json LICENSE ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY skills/legba/scripts/runtime ./skills/legba/scripts/runtime/
COPY platform/worker.mjs platform/example-site.mjs ./platform/
COPY deploy/hypeman/guest.mjs ./deploy/hypeman/
# Hypeman's exec init starts as root. Drop privileges before starting Node.
ENTRYPOINT ["/usr/bin/setpriv","--reuid=node","--regid=node","--init-groups","--no-new-privs","/usr/local/bin/node","deploy/hypeman/guest.mjs"]
