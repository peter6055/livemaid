FROM node:22-alpine

# lsattr lets the collector verify the pre-created ledger's append-only (+a) flag. The collector
# runs as a dedicated non-root UID with no capabilities and a read-only root filesystem.
RUN apk add --no-cache e2fsprogs \
  && addgroup -g 20001 -S auditc \
  && adduser -u 20001 -S -G auditc -H -s /sbin/nologin auditc

WORKDIR /opt/audit-collector
COPY deploy/audit-collector/server.mjs /opt/audit-collector/server.mjs
COPY deploy/audit-collector/healthcheck.mjs /opt/audit-collector/healthcheck.mjs
RUN chown -R 20001:20001 /opt/audit-collector && chmod 0555 /opt/audit-collector

USER 20001:20001
ENV NODE_ENV=production
ENV AUDIT_COLLECTOR_PORT=9443
EXPOSE 9443
HEALTHCHECK --interval=15s --timeout=4s --retries=3 CMD ["node", "/opt/audit-collector/healthcheck.mjs"]
ENTRYPOINT ["node", "/opt/audit-collector/server.mjs"]
