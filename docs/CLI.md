# PrismCop Zero-Ruby CLI Reference

Run PrismCop directly from your terminal, pre-commit hooks, or CI pipelines without installing Ruby, Bundler, or the `rubocop` gem. The CLI shares the exact `@ruby/prism` WASM engine used by the editor extension, with built-in SHA-256 content-hash caching (`.prismcop_cache`) and `node:worker_threads` parallel scanning (auto-enabled at `>= 32` uncached files, up to 8 workers).

---

## Setup (Local Build & Optional PATH Link)

`dist/cli.js` is excluded from the editor `.vsix` to keep extension installs compact. Build it from a repository checkout:

```bash
# Build dist/cli.js (or via Docker: docker compose run --rm dev npm run build)
npm run build

# Run directly with Node.js (zero Ruby required)
node /path/to/prismcop/dist/cli.js .

# Optional: link `prismcop` onto your PATH from the repository root
npm link
```

---

## Usage Examples

Once linked as `prismcop` (or substituting `node /path/to/prismcop/dist/cli.js`):

```bash
# Scan the current workspace with RuboCop-style ^^^ caret frames (cached + auto-parallel)
prismcop .

# Baseline a legacy repository into .prismcop_todo.yml and wire .prismcop.yml
prismcop --auto-gen-config

# Apply safe auto-fixes in-place
prismcop --auto-correct app/

# Force 4 worker threads without reading/writing the cache
prismcop --no-cache --parallel 4 app/

# Output SARIF 2.1.0 JSON for GitHub Code Scanning / PR annotations
prismcop --format sarif . > prismcop.sarif

# Output zero-ANSI single-line compact format for coding-agent loops & problem matchers
prismcop --format compact .

# Output GitHub Actions annotations (auto-enabled when GITHUB_ACTIONS=true)
prismcop --format github .

# Output RuboCop-compatible JSON
prismcop --format json app/

# Run only selected cops or departments
prismcop --only Performance/Detect,Rails/FindEach app/

# Override detected Ruby/Rails versions for CI matrix checks
prismcop --target-ruby-version 2.6 --target-rails-version 5.2 app/

# Lint from stdin
cat app/models/user.rb | prismcop --stdin app/models/user.rb
```

---

## CLI Flags

| Flag                     | Alias | Values / Default                                    | Description                                                                                                       |
| :----------------------- | :---- | :-------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------- |
| `[paths...]`             | —     | Default: `.`                                        | Files or directories to scan (`.rb`, `.rake`, `Gemfile`, `Rakefile`, `.ru`, `.gemspec`).                          |
| `--format`               | `-f`  | `text` \| `json` \| `github` \| `sarif` \| `compact` (default: `text`) | Output formatter. Auto-switches to `github` when `GITHUB_ACTIONS=true` and `-f` is omitted. |
| `--auto-correct`         | `-a`  | Boolean (`false`)                                   | Apply safe auto-fixes in-place to scanned files (automatically bypasses cache).                                   |
| `--auto-gen-config`      | —     | Boolean (`false`)                                   | Scan ignoring existing `.prismcop_todo.yml`, generate deterministic `.prismcop_todo.yml` (never silencing `Lint/Syntax`), and safely wire `inherit_from` in `.prismcop.yml`. Exits `0` on success, `1` on `Lint/Syntax` or I/O errors. |
| `--only`                 | —     | Comma-separated cops                                | Run only specified cops or departments (e.g., `--only Performance/Detect,Lint/Syntax`).                           |
| `--except`               | —     | Comma-separated cops                                | Exclude specified cops or departments.                                                                            |
| `--config`               | `-c`  | File path                                           | Explicit path to `.prismcop.yml` or `.rubocop.yml`.                                                               |
| `--target-ruby-version`  | —     | e.g., `2.1`, `3.2`, `4.0`                           | Override auto-detected Ruby version for version-gated cops.                                                       |
| `--target-rails-version` | —     | e.g., `3.2`, `5.2`, `7.1`, `8.0`                    | Override auto-detected Rails version for Rails version-gated cops.                                                |
| `--fail-level`           | —     | `convention` \| `warning` \| `error` (`convention`) | Minimum offense severity required to exit with code `1`.                                                          |
| `--cache` / `--no-cache` | —     | Default: enabled                                    | Enable or disable SHA-256 content-hash caching (`.prismcop_cache`). Bypassed for `-a` and `--stdin`.              |
| `--cache-file`           | —     | Default: `.prismcop_cache`                          | Custom path for the content-hash cache file.                                                                      |
| `--parallel`             | —     | Positive integer (default: auto)                    | Number of `worker_threads` workers. Auto-activates `min(CPUs, 8)` at `>= 32` uncached files; pass `1` to disable. |
| `--no-color`             | —     | Boolean (`false`)                                   | Disable ANSI colors in `text` output (auto-disabled when stdout is not a TTY).                                    |
| `--stdin`                | —     | `<filename>`                                        | Read Ruby source from `stdin` using `<filename>` as the virtual path.                                             |
| `--version`              | `-v`  | —                                                   | Print `PrismCop v0.3.7` and exit `0`.                                                                             |
| `--help`                 | `-h`  | —                                                   | Print CLI usage and exit `0`.                                                                                     |

---

## Exit Codes

| Code | Meaning                                                                 |
| :--- | :---------------------------------------------------------------------- |
| `0`  | Clean scan (or all offenses resolved via `--auto-correct`).             |
| `1`  | One or more unfixed offenses at or above `--fail-level`.                |
| `2`  | Invalid CLI arguments, unreadable path, or malformed YAML configuration.|
