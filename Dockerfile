# syntax=docker/dockerfile:1
FROM node:20-alpine

# Run as a non-root user.
RUN addgroup -S apex && adduser -S apex -G apex

WORKDIR /app

# Install production dependencies first (better layer caching).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Application source.
COPY . .

# Persistent state lives under /data; mount a volume there on the host.
ENV NODE_ENV=production \
    APEX_HOST=0.0.0.0 \
    APEX_DATA_DIR=/data \
    APEX_ARTIFACT_DIR=/data/artifacts \
    APEX_WORK_DIR=/data/builds

RUN mkdir -p /data && chown -R apex:apex /app /data

USER apex

EXPOSE 8787

# APEX_PACKAGE_KEY, APEX_CLOUD_*, APEX_JWT_SECRET, APEX_SIGNING_KEY, APEX_PUBLIC_URL,
# and PORT must be provided by the host at runtime. Do not bake secrets into the image.
CMD ["node", "bin/apex-package.js", "serve"]
