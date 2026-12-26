# check=skip=InvalidDefaultArgInFrom
# Supplied per-arch by build.yaml. Supervisor warns that build.yaml is
# deprecated in favour of declaring this here, but a Dockerfile ARG can only
# carry one default, and the only multi-arch HA base image is amd64/arm64 —
# hardcoding it would silently drop the 32-bit arches config.yaml still lists.
# So build.yaml stays until HA stops publishing the 32-bit bases (#44).
ARG BUILD_FROM

# ----------------------------------------------------------------------------
# Builder stage: install production node_modules on the *build host* arch.
# Production deps (mqtt, xml2js, adm-zip, sql.js) are pure JS/WASM, so the
# tree is portable across Alpine arches. Running `npm ci` under QEMU for
# aarch64/armv7 has caused intermittent SIGILL crashes in CI.
# ----------------------------------------------------------------------------
ARG BUILDPLATFORM
# Multi-arch index digest for alpine:3.24 — BUILDPLATFORM still selects the
# host arch; the pin stops the tag floating underneath us.
FROM --platform=${BUILDPLATFORM:-linux/amd64} alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e AS builder

RUN apk add --no-cache nodejs npm

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && \
    npm cache clean --force

# ----------------------------------------------------------------------------
# Runtime stage: only the packages the addon actually needs at runtime.
# curl + unzip are kept because managed-mode's cont-init.d C-Gate installer
# uses them; netcat-openbsd is used by cgateweb-serial-diagnostics.
# ----------------------------------------------------------------------------
FROM $BUILD_FROM

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# OpenJDK 17 is not packaged for every Alpine arch (armv7/armhf/i386 on 3.21
# have only OpenJDK 8 — verified against pkgs.alpinelinux.org). Prefer 17 where
# available; fall back to OpenJDK 8 so managed-mode C-Gate still has a JRE on
# 32-bit ARM/x86. Remote-mode users only need nodejs.
ARG BUILD_ARCH
RUN \
    apk add --no-cache \
        nodejs \
        curl \
        unzip \
        netcat-openbsd && \
    if apk add --no-cache openjdk17-jre-headless; then \
        echo "Installed openjdk17-jre-headless (arch=${BUILD_ARCH:-unknown})"; \
    else \
        echo "openjdk17 unavailable; installing openjdk8-jre-base (arch=${BUILD_ARCH:-unknown})"; \
        apk add --no-cache openjdk8-jre-base; \
    fi

WORKDIR /app

# node_modules from the builder stage (no npm needed in the runtime image)
COPY --from=builder /app/node_modules ./node_modules

# package.json is read at runtime for the version string (src/constants.js,
# src/cgateWebBridge.js diagnostics, etc.) - keep it but skip the lockfile.
COPY package.json ./

COPY src/ ./src/
COPY public/ ./public/
COPY index.js ./

RUN mkdir -p /data /share/cgate

COPY rootfs /

COPY run.sh /
RUN chmod a+x /run.sh && \
    chmod a+x /etc/cont-init.d/*.sh && \
    chmod a+x /etc/services.d/*/run && \
    chmod a+x /etc/services.d/*/finish && \
    chmod a+x /usr/bin/cgateweb-serial-diagnostics && \
    chmod a+x /usr/bin/cgateweb-recover-serial

ARG BUILD_ARCH
ARG BUILD_DATE
ARG BUILD_REF
ARG BUILD_VERSION

LABEL \
    io.hass.name="C-Gate Web Bridge" \
    io.hass.description="Bridge between Clipsal C-Bus systems and MQTT/Home Assistant" \
    io.hass.arch="${BUILD_ARCH}" \
    io.hass.type="addon" \
    io.hass.version="${BUILD_VERSION}" \
    maintainer="Doug Rathbone <doug@dougrathbone.com>" \
    org.opencontainers.image.title="C-Gate Web Bridge" \
    org.opencontainers.image.description="Bridge between Clipsal C-Bus systems and MQTT/Home Assistant" \
    org.opencontainers.image.vendor="Doug Rathbone" \
    org.opencontainers.image.authors="Doug Rathbone <doug@dougrathbone.com>" \
    org.opencontainers.image.licenses="MIT" \
    org.opencontainers.image.url="https://github.com/dougrathbone/cgateweb" \
    org.opencontainers.image.source="https://github.com/dougrathbone/cgateweb" \
    org.opencontainers.image.documentation="https://github.com/dougrathbone/cgateweb" \
    org.opencontainers.image.created=${BUILD_DATE} \
    org.opencontainers.image.revision=${BUILD_REF} \
    org.opencontainers.image.version=${BUILD_VERSION}

# Liveness probe: an HTTP request to /healthz, not a TCP connect. The kernel
# completes a TCP handshake even while the Node.js event loop is blocked, so a
# connect-only check passes for a wedged bridge; an HTTP answer needs the loop
# to respond. /healthz does not depend on C-Gate state, so a C-Gate outage
# alone does not mark the container unhealthy. Supervisor restarts an unhealthy
# add-on when its Watchdog is on, and managed mode downloads C-Gate before the
# bridge starts, so start-period has to outlast that: the installer allows one
# download attempt 600s. The first passing probe ends the start period early, so
# a long one does not delay spotting a bridge that wedges later.
HEALTHCHECK --interval=30s --timeout=10s --start-period=900s --retries=3 \
    CMD curl -fsS --max-time 5 http://127.0.0.1:8080/healthz >/dev/null || exit 1

CMD [ "/run.sh" ]
