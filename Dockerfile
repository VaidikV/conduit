# Conduit image. Node 24, no build step: the app runs on tsx.
FROM node:24-slim

WORKDIR /app

# Install dependencies first for a stable layer. The repo does not track a
# package-lock.json, so plain install (not ci) is the correct command here.
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY . .

# The API listens on $PORT when set (Fly, Render), else $API_PORT, else 3000.
ENV NODE_ENV=production
EXPOSE 3000

# Default command runs the API. The worker and scheduler override it:
#   worker:    npx tsx src/worker/index.ts
#   scheduler: npx tsx src/scheduler/index.ts
CMD ["npx", "tsx", "src/api/index.ts"]
