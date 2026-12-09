#!/bin/sh
# Pause or resume every agent on the agent-guard board Writes broadcast.txt into the plugin folder, or into AGENT_GUARD_STATE_DIR if your config sets stateDir.
case "$1" in pause|resume) ;; *) echo "usage: $0 pause|resume"; exit 2;; esac
printf %s "$1" > "${AGENT_GUARD_STATE_DIR:-$(dirname "$0")}/broadcast.txt"
echo "queued $1"
