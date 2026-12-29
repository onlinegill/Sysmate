# Vendored Needle 3 runtime

These are the two files Sysmate needs for the optional, opt-in **local quick check** on watches.
They are third-party artifacts, **Apache-2.0**, from Cactus Compute. Nothing here is built by
Sysmate; the exact bytes are pinned and verified during the Docker build (`sha256sum -c SHA256SUMS`).

| File | What | Pinned revision |
|---|---|---|
| `cactus` | Linux x86_64 CLI, Cactus runtime 4.1.4 | `Cactus-Compute/cactus` @ `f4ab2741203a282c6e7b89983de2b5e5b2e805a8`, `releases/4.1.4/linux-x86_64/cactus` |
| `needle3.cact` | Needle 3 weights (34 MB) | `Cactus-Compute/needle3` @ `d6c7d6a2e9655505e0f8e23339356dd1705900eb`, `needle3.cact` |

Upstream: <https://github.com/cactus-compute/cactus> (Apache-2.0, including prebuilt runtime
binaries) and <https://huggingface.co/Cactus-Compute/needle3> (Apache-2.0). See the root
`NOTICE` for the attribution Sysmate ships.

## Why these are checked in

Sysmate's images are reproducible and the server has no reason to reach Hugging Face at build or
run time. Vendoring means:

- no network dependency during `docker compose up -d --build`;
- a single pinned, checksum-verified copy, rather than a download that could change;
- the runtime is fully offline. Sysmate sets `HF_HUB_OFFLINE=1`, `CACTUS_TELEMETRY=0` and
  `DO_NOT_TRACK=1` for every invocation.

If either file is missing, `NeedleExtractor.available` is false and every watch simply keeps
asking a model. The fast path is per-watch opt-in (`Quick check` in the watch editor), default
`Ask a model`.

## Updating

1. Download the exact files from the pinned revisions, or deliberately choose new ones.
2. Update `SHA256SUMS` with `shasum -a 256 cactus needle3.cact > SHA256SUMS`.
3. Update the revisions in this README and the `NOTICE` attribution.
4. Re-run the held-out evaluation in `docs/SCENARIOS.md` / `apps/server/test/needle-recipes.test.ts`
   before shipping, and check the Dockerfile's checksum step still passes.

The CLI is a dynamically linked Linux x86_64 ELF binary (glibc). Sysmate's runtime image is
`node:22-bookworm-slim`, which provides it. A different host architecture needs the matching
platform folder from the Cactus runtime repository.
