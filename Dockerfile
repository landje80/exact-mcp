FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY app.js ./
COPY dist ./dist
COPY test ./test
# Een mislukte test stopt de build, dus die versie komt niet live.
RUN node test/booking.test.js && node test/journal.test.js && node test/journal-flow.test.js && node test/connector-auth.test.js
# tokens, concepten, auditlog en uploads: koppel hier een blijvend volume
RUN mkdir /data && chown node:node /data
USER node
ENV NODE_ENV=production PORT=3000 TOKEN_STORE_PATH=/data/tokens.json
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["node", "app.js"]
