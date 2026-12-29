# BladeBro Add-on for Sysmate

Optional Sysmate add-on that provides bots with a real Chromium browser to click, fill forms, and read JavaScript-rendered pages.

## Setup

1. Place the verified `bladebro` Linux x64 binary at `/data/bin/bladebro` on the shared data volume (`chmod 755`, owned by the container user).
   - Release: https://github.com/dondai44423/bladebro/releases/tag/v4.8.2
   - Verify SHA-256 against the release's `.sha256` file before enabling.
2. Enable `"bladebro"` in `sysmate.addons.enabled` (Settings → Add-ons or database settings table) and restart the `sysmate` container.
3. Update checks are disabled by default via `BLADE_NO_UPDATE_CHECK=1`.

## Security Notes

- `readOnlyTools` is scoped to `see` and `vision` only; `act`, `run`, and `state` require approval.
- Bots should never log into any account unless explicitly requested by the user.

## Removal

Stop BladeBro, disable it in Settings → Add-ons, and remove the binary and add-on directory.
