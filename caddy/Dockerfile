# Caddy with the rate-limiting module, which is not in the stock image.
#
# Rebuild after changing this file:  docker compose build --pull caddy
FROM caddy:2-builder AS builder

RUN xcaddy build --with github.com/mholt/caddy-ratelimit

FROM caddy:2
COPY --from=builder /usr/bin/caddy /usr/bin/caddy
