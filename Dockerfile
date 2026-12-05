FROM node:22-alpine
RUN apk add --no-cache git
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY scripts ./scripts
# the draw.io version comes from the file DRAWIO_VERSION; the build args
# DRAWIO_VERSION / DRAWIO_COMMIT override it (to try another version) or pin the commit
COPY DRAWIO_VERSION ./
ARG DRAWIO_VERSION=
ARG DRAWIO_COMMIT=
RUN DRAWIO_VERSION=${DRAWIO_VERSION} DRAWIO_COMMIT=${DRAWIO_COMMIT} node scripts/fetch-drawio.mjs && apk del git
COPY server ./server
COPY public ./public
RUN mkdir -p /data && chown node:node /data
ENV PORT=8080 DATA_DIR=/data
VOLUME /data
EXPOSE 8080
USER node
CMD ["node", "server/server.mjs"]
