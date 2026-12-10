FROM node:22-bookworm-slim

RUN groupadd --system --gid 1001 vault \
  && useradd --system --uid 1001 --gid vault --home-dir /data/vault --shell /usr/sbin/nologin vault \
  && mkdir -p /opt/vault-broker /data/vault \
  && chown -R vault:vault /opt/vault-broker /data/vault \
  && chmod 0700 /data/vault

WORKDIR /opt/vault-broker

COPY --chown=vault:vault package.json ./
COPY --chown=vault:vault bin/ ./bin/
COPY --chown=vault:vault src/ ./src/

RUN chmod 0755 /opt/vault-broker/bin/vault-broker.mjs

ENV NODE_ENV=production \
    VAULT_HOST=0.0.0.0 \
    VAULT_PORT=3230 \
    VAULT_DATA_DIR=/data/vault \
    VAULT_BACKEND=local-envelope \
    NEO_MCP_URL=http://neo:9010/mcp

USER vault

EXPOSE 3230

CMD ["node", "/opt/vault-broker/bin/vault-broker.mjs"]
