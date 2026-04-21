#!/bin/bash
# Update DuckDNS with current EC2 public IP
# Runs every 5 minutes via cron
# Set DUCKDNS_TOKEN in /opt/routerdash/.env

source /opt/routerdash/.env 2>/dev/null || true

DOMAIN="routerdash"
TOKEN="${DUCKDNS_TOKEN}"
IP=$(curl -s http://169.254.169.254/latest/meta-data/public-ipv4)

curl -s "https://www.duckdns.org/update?domains=${DOMAIN}&token=${TOKEN}&ip=${IP}" \
     -o /var/log/duckdns.log
