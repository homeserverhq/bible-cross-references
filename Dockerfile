FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
# The site is served at the root of the container. It carries a reserved origin instead of a real
# one; the server substitutes SITE_ORIGIN when it starts, so the same image works on any host.
ENV BASE_PATH=/
ENV SITE_ORIGIN_RUNTIME=1
# The complete site: cross-references, all six translations, and the original-language words.
RUN npm run build

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
# `dist/` is the whole self-contained site, datasets included. Point the API at the same files
# instead of carrying a second copy under `public/data`.
ENV DATA_DIR=/app/dist/data
COPY --from=build /app/package.json ./
COPY --from=build /app/server ./server
COPY --from=build /app/src ./src
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '3000') + '/healthz').then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "server/main.ts"]
