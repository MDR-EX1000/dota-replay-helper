#!/bin/sh
set -eu
[ "$RENEWED_LINEAGE" = /etc/letsencrypt/live/34-94-118-19.sslip.io ] || exit 0
/usr/sbin/nginx -t
/usr/bin/systemctl reload nginx
