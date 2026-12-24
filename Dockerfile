# SPDX-License-Identifier: GPL-3.0-or-later
# Builds the WebAssembly decoder and the site, then serves the plain files with the headers they need.
# The decoder needs the pinned submodules. Build systems that pass no .git folder have none, so clone here.
FROM emscripten/emsdk:7.0.5 AS build
RUN apt-get update && apt-get install -y --no-install-recommends ninja-build cmake git ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=node:24.22.1-bookworm-slim /usr/local /opt/node
ENV PATH=/opt/node/bin:$PATH CI=true
# A changed source tree starts a new clone.
COPY . /context
RUN git clone --depth 1 --recurse-submodules --shallow-submodules https://github.com/ilazim/DSDWeb /app
WORKDIR /app
RUN corepack pnpm install --frozen-lockfile
RUN corepack pnpm build:engine
RUN corepack pnpm build

FROM caddy:2-alpine
COPY --from=build /app/apps/web/dist /srv
COPY <<'C' /etc/caddy/Caddyfile
{
	admin off
	auto_https off
}
:{$PORT:3000} {
	root * /srv
	encode zstd gzip
	header {
		Cross-Origin-Opener-Policy same-origin
		Cross-Origin-Embedder-Policy credentialless
		X-Content-Type-Options nosniff
		Referrer-Policy strict-origin-when-cross-origin
	}
	try_files {path} /index.html
	file_server
}
C
EXPOSE 3000
