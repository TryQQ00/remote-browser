FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install -y --no-install-recommends squid netcat-openbsd ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY deploy/squid/squid.conf /etc/squid/squid.conf

RUN mkdir -p /etc/squid /var/log/squid /var/spool/squid /run/squid \
    && chown -R proxy:proxy /var/log/squid /var/spool/squid /run/squid

USER proxy

EXPOSE 3128

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=5 \
    CMD nc -z 127.0.0.1 3128 || exit 1

CMD ["squid", "-N", "-f", "/etc/squid/squid.conf"]
