# DonSeTch addon for Sysmate

Web fetch, search, crawl, screenshot for the bots (dondai44423/donsetch,
same author as BladeBro). Pinned v5.5.13 (2026-11-25), SHA256 verified
against the GitHub release. AGPL v3.

- Binary: /data/bin/donsetch (+ libonnxruntime.so next to it) on the
  the shared `/data` volume.
- Launcher: donsetch.sh -> donsetch mcp --supervised (stdio MCP).
- Tools: web_search, web_fetch, web_crawl, web_screenshot (all read-only).
- Use DonSeTch for search + fast reading; BladeBro for JS pages, bot
  walls, clicks, forms, logins.
- Updates: manual only, after a fresh vetting entry. Never run
  `donsetch update` from the bots.
- Removal: disable addon-donsetch-0, delete this folder and
  /data/bin/donsetch + /data/bin/libonnxruntime.so.
