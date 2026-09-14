# Base image tag and the playwright version in package.json MUST stay in
# lockstep, or the pinned browser build won't be found at runtime.
FROM mcr.microsoft.com/playwright:v1.63.0-noble AS build
WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: `prepare` would run tsc before src/ exists.
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src/ src/
RUN npx tsc && cp src/oauth.mjs dist/

FROM mcr.microsoft.com/playwright:v1.63.0-noble
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
# --ignore-scripts: the `prepare` script runs tsc, which is a devDependency;
# compilation happened in the build stage and browsers ship in the image.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/dist/ dist/

# Non-root default (Chromium refuses to sandbox as root). NOTE: pwuser is
# uid 1001 in noble images; docker-compose.yml overrides `user:` to match
# the uid that owns the bind-mounted state dir.
USER pwuser

ENV PROJECTIONLAB_HOST=0.0.0.0
EXPOSE 7301
CMD ["node", "dist/cli.js", "daemon"]
