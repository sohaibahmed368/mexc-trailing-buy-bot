FROM node:20-alpine

WORKDIR /usr/src/app

COPY package.json ./
COPY backend/package.json ./backend/

RUN cd backend && npm install --omit=dev

COPY backend/ ./backend/
COPY frontend/dist/ ./frontend/dist/

EXPOSE 8100

ENV NODE_ENV=production
ENV PORT=8100

CMD ["node", "backend/server.js"]
