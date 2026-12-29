#!/bin/bash
# BladeBro launcher for the Sysmate addon. Updates stay OFF: a new version
# needs a fresh vetting entry before it runs here.
# Sysmate runs in Docker: the binary lives on the shared data volume so the
# container can run it, and Chrome is the container's own Chromium.
export BLADE_NO_UPDATE_CHECK=1
export CHROME_PATH=/usr/bin/chromium
exec /data/bin/bladebro "$@"
