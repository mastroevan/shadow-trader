FROM node:22-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN --mount=type=cache,id=shadow-trader-npm,target=/root/.npm npm ci --prefer-offline

FROM node:22-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN --mount=type=cache,id=shadow-trader-npm,target=/root/.npm npm ci --prefer-offline --omit=dev
COPY --from=build /app/.next ./.next
EXPOSE 3000
CMD ["npm", "start"]
