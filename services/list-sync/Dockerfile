FROM node:24-alpine
WORKDIR /srv/list-sync
COPY --chown=node:node schema.ts server.mjs accounts.mjs ./
RUN mkdir -p /var/lib/list-sync && chown node:node /var/lib/list-sync
USER node
ENV SYNC_HOST=0.0.0.0 SYNC_PORT=47281 SYNC_DATA=/var/lib/list-sync
CMD ["node", "server.mjs"]
