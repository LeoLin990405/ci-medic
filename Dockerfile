# CI Medic A-level host image (C8-IMG-01).
FROM node:26.13.1-trixie-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

COPY src ./src
COPY contracts ./contracts
COPY scripts ./scripts
COPY migrations ./migrations
COPY fixtures ./fixtures

RUN mkdir -p /app/data/blobs \
  && chown -R 10001:10001 /app/data /app/data/blobs \
  && chmod 0700 /app/data/blobs

USER 10001

EXPOSE 8787
CMD ["node", "--experimental-strip-types", "src/main.ts"]
