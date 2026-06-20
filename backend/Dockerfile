# MFlow backend → Cloud Run. Builds TS to dist/ and runs node.
# Cloud Run injects PORT; index.ts reads process.env.PORT (|| 4000).
FROM node:20-slim
WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build          # tsc → dist/

ENV NODE_ENV=production
CMD ["node", "dist/index.js"]
