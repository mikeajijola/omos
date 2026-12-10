FROM node:22-bookworm-slim

# Install Android Debug Bridge client (Debian bookworm package for android-tools-adb).
RUN apt-get update && apt-get install -y --no-install-recommends \
    adb \
  && rm -rf /var/lib/apt/lists/*

# Create a dedicated non-root user (UID/GID 10001) with a writable state dir
# for ADB RSA keys and local daemon metadata (works with readOnlyRootFilesystem
# when /var/lib/android-bridge and /tmp are mounted as emptyDir).
RUN groupadd --gid 10001 androidbridge \
  && useradd --uid 10001 --gid 10001 --home-dir /var/lib/android-bridge --shell /usr/sbin/nologin --create-home androidbridge \
  && mkdir -p /var/lib/android-bridge/.android /opt/android-bridge \
  && chown -R 10001:10001 /var/lib/android-bridge

WORKDIR /opt/android-bridge

COPY --chown=10001:10001 bin/ ./bin/
COPY --chown=10001:10001 src/ ./src/

RUN chmod 0755 /opt/android-bridge/bin/android-bridge.mjs

ENV NODE_ENV=production \
    HOME=/var/lib/android-bridge \
    ANDROID_USER_HOME=/var/lib/android-bridge/.android \
    ANDROID_BRIDGE_HOST=0.0.0.0 \
    ANDROID_BRIDGE_PORT=3240 \
    ANDROID_ADB_HOST=android \
    ANDROID_ADB_PORT=5555 \
    ANDROID_SESSION_TTL_SECONDS=600

USER 10001:10001

EXPOSE 3240

ENTRYPOINT ["node", "/opt/android-bridge/bin/android-bridge.mjs"]
