#!/bin/bash
# DonSeTch launcher for the Sysmate addon. Updates stay manual: a new version
# needs a fresh vetting entry before it runs here.
# Sysmate runs in Docker: the binary lives on the shared data volume so the
# container can run it. libonnxruntime.so sits next to it in /data/bin.
exec /data/bin/donsetch "$@"
