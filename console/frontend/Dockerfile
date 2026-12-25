# Multi-Stage Dockerfile for NeroNet Enterprise Management Console Frontend
# Stage 1: Build Vite React SPA
# The bundle is the same bytes on every architecture, so it is built once on the build
# host's own platform; only the nginx stage below is per-architecture. Built under
# emulation, the arm64 npm install hung for the whole 45-minute CI limit (16 Nov 2026).
FROM --platform=$BUILDPLATFORM node:22.24.0-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
# Browser session protocol baked into the SPA: 2 = per-issuance HttpOnly credentials
# selected by the server (src/services/browserContext.ts). The backend of the same
# release accepts both; an empty value builds the legacy client for a rollback.
ARG VITE_BROWSER_PROTOCOL=2
ENV VITE_BROWSER_PROTOCOL=$VITE_BROWSER_PROTOCOL
RUN npm run build

# Stage 2: Production Nginx Server
# 1.30 is the stable branch and its image has OpenSSL 3.5, the first with X25519MLKEM768, which
# nginx.conf.template asks for. With an older image nginx does not start.
FROM nginx:1.30.9-alpine AS runner
COPY --from=builder /app/dist /usr/share/nginx/html
# Rendered at start by the image's envsubst step into /etc/nginx/conf.d/default.conf.
# Only variables defined in the environment are substituted, so nginx's own
# $request_uri and friends pass through unchanged.
ENV NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1
# The template needs a value: with none the directive would keep the literal variable
# name and nginx would not start. Loopback means "no proxy is trusted".
ENV NERONET_TRUSTED_PROXY=127.0.0.1
# Where /drop-blob/ goes: the profile gateway's NeroDrop mailbox on the compose network
# (docker-compose.gateway.yml), and the largest request body accepted on the way. The
# gateway enforces its own, exact limits.
ENV NERONET_DROP_UPSTREAM=gateway:8788
ENV NERONET_DROP_MAX_BODY=300m
COPY nginx.conf.template /etc/nginx/templates/default.conf.template
# Where the certificate comes from (NERONET_TLS_MODE=internal|acme): writes the files the
# template includes and, in acme mode, reloads nginx when a renewed certificate arrives.
# The build writes the internal-mode files once so that `nginx -t` passes on the bare
# image; the entrypoint step rewrites them for the mode the container runs in.
COPY tls/neronet-tls.sh /usr/local/lib/neronet/neronet-tls.sh
COPY tls/acme-http.conf.template /usr/local/lib/neronet/acme-http.conf.template
COPY tls/40-neronet-tls.sh /docker-entrypoint.d/40-neronet-tls.sh
RUN chmod 755 /usr/local/lib/neronet/neronet-tls.sh /docker-entrypoint.d/40-neronet-tls.sh \
 && /usr/local/lib/neronet/neronet-tls.sh setup
ENV NERONET_TLS_MODE=internal
EXPOSE 8443
# 8443 is TLS-only; the probe uses the loopback health listener in the template.
# In acme mode it answers 503 until the first certificate has been published.
HEALTHCHECK --interval=10s --timeout=3s --retries=3 CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:8090/healthz || exit 1
CMD ["nginx", "-g", "daemon off;"]
