# Repository Agent Guidelines

## Structural Ratchet (`deslop-please`)
Before committing structural changes in `src/` or `tests/`, run `deslop-please --allow .deslop-please.allow` and keep it at 0 errors.
Fix new cycles, tangles, long files, or flaky unit timers from first principles; never silence them with mechanical splits or pass-through wrappers.
