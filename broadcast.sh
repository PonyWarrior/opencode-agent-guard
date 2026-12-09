#!/bin/sh
# Pause or resume every agent on the agent-guard board (uses the plugin folder; set stateDir? write broadcast.txt there).
case "$1" in pause|resume) ;; *) echo "usage: $0 pause|resume"; exit 2;; esac
printf %s "$1" > "${AGENT_GUARD_STATE_DIR:-$(dirname "$0")}/broadcast.txt"
echo "queued $1"
