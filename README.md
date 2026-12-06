# PrismCop

**Zero-dependency, sub-50ms Ruby and Ruby on Rails static analysis, CLI, and quick-fixes for VS Code, Antigravity, and CI pipelines—powered by `@ruby/prism` compiled to WebAssembly.**

No local Ruby installation, `rbenv`/`rvm`/`asdf` shims, Bundler environment, or `rubocop` gem required.

---

## Key Features

* **Zero External Runtime (Editor + CI):** Runs 100% in Node.js via `@ruby/prism` WASM—identical diagnostics and safe auto-fixes inside VS Code/Antigravity and headless CI pipelines via the standalone `prismcop` CLI.
* **Real-Time Syntax Error Diagnostics (`Lint/Syntax`):** Surfaces `@ruby/prism` parse errors (unclosed `def`/`class`/`module`/blocks, malformed expressions) immediately on keystroke without crashing the rule runner.
* **Multi-Ruby Version Awareness (`2.1` → `3.4+`):** Automatically resolves each workspace folder's target Ruby version in priority order:
  1. `prismcop.targetRubyVersion` setting *(scoped per workspace folder)* / `--target-ruby-version` CLI flag
  2. `.prismcop.yml` or `.rubocop.yml` (`AllCops.TargetRubyVersion`)
  3. `.ruby-version` or `.tool-versions` (`ruby x.y.z`, including JRuby target mapping)
  4. `Gemfile.lock` (`RUBY VERSION`) or `Gemfile` (`ruby "x.y.z"`)
  5. Default fallback: `3.3`
* **Drop-In RuboCop Compatibility:**
  * Walks upward for `.prismcop.yml` (preferred) or `.rubocop.yml`, plus explicit `prismcop.configPath` / `--config`.
  * Supports local `inherit_from` (e.g., `.rubocop_todo.yml`), `AllCops: Exclude`, per-cop `Exclude`/`Include` globs, cop/department `Enabled: false`, `EnforcedStyle`, and `Severity` overrides.
  * Excludes `vendor/**`, `node_modules/**`, `tmp/**`, `log/**`, `db/schema.rb`, `bin/**`, and `.git/**` by default.
  * Honors inline `# rubocop:disable` and `# prismcop:disable` (`enable` and `todo` variants) for cops, departments, and `all` (`Lint/Syntax` is always non-suppressible).
* **Safe & Unsafe Quick-Fix Tiers + One-Click Disable:**
  * **`source.fixAll`** and CLI **`--auto-correct`** apply only syntax-preserving safe fixes by default (`prismcop.fixAll.includeUnsafe: false`) using document-versioned `TextDocumentEdit`s.
  * Behavior-changing fixes remain available via **Quick Fix** (`Cmd + .` / `Ctrl + .`), clearly labeled `(unsafe)`.
  * Every suppressible diagnostic also offers **`Disable <Cop/Name> for this line`** to append or merge an inline `# rubocop:disable` comment.

---

## Quick Start (Editor)

1. Install **PrismCop** from the Extensions marketplace / Open VSX (`syrens.prismcop`) or via **Install from VSIX...**.
2. Open any `.rb`, `.rake`, `Gemfile`, `Rakefile`, `.ru`, or `.gemspec` file—diagnostics appear immediately on keystroke.
3. Press `Cmd + .` (`Ctrl + .` on Windows/Linux) on any highlighted offense to apply a quick-fix or disable it for the current line, or enable safe auto-fixes on save in `settings.json`:

```json
{
  "editor.codeActionsOnSave": {
    "source.fixAll": "explicit"
  }
}
```

---

## Zero-Ruby CI CLI (`prismcop`)

Run PrismCop directly in CI or pre-commit hooks without installing Ruby or `rubocop`:

```bash
# Scan the current workspace with RuboCop-style ^^^ caret frames
npx prismcop .

# Apply safe auto-fixes in-place
npx prismcop --auto-correct app/

# Output GitHub Actions annotations (auto-enabled when GITHUB_ACTIONS=true)
npx prismcop --format github .

# Output RuboCop-compatible JSON
npx prismcop --format json app/

# Lint from stdin
cat app/models/user.rb | npx prismcop --stdin app/models/user.rb
```

### CLI Flags

| Flag | Alias | Values / Default | Description |
| :--- | :--- | :--- | :--- |
| `[paths...]` | — | Default: `.` | Files or directories to scan (`.rb`, `.rake`, `Gemfile`, `Rakefile`, `.ru`, `.gemspec`). |
| `--format` | `-f` | `text` \| `json` \| `github` (default: `text`) | Output formatter. Auto-switches to `github` when `GITHUB_ACTIONS=true` and `-f` is omitted. |
| `--auto-correct` | `-a` | Boolean (`false`) | Apply safe auto-fixes in-place to scanned files. |
| `--only` | — | Comma-separated cops | Run only specified cops or departments (e.g., `--only Performance/Detect,Lint/Syntax`). |
| `--except` | — | Comma-separated cops | Exclude specified cops or departments. |
| `--config` | `-c` | File path | Explicit path to `.prismcop.yml` or `.rubocop.yml`. |
| `--target-ruby-version` | — | e.g., `2.1`, `3.2`, `3.4` | Override auto-detected Ruby version for version-gated cops. |
| `--fail-level` | — | `convention` \| `warning` \| `error` (`convention`) | Minimum offense severity required to exit with code `1`. |
| `--no-color` | — | Boolean (`false`) | Disable ANSI colors in `text` output (auto-disabled when stdout is not a TTY). |
| `--stdin` | — | `<filename>` | Read Ruby source from `stdin` using `<filename>` as the virtual path. |
| `--version` | `-v` | — | Print `PrismCop v0.2.0` and exit `0`. |
| `--help` | `-h` | — | Print CLI usage and exit `0`. |

**Exit Codes:** `0` (clean / all offenses resolved), `1` (unfixed offenses at or above `--fail-level`), `2` (invalid CLI args, unreadable path, or malformed explicit YAML config).

---

## Included Rules (`v0.2.0` — 26 Cops + `Lint/Syntax`)

### `SyntaxCompat/*` — Multi-Ruby Compatibility Guards

| Rule | Target Ruby | Description | Auto-Fix |
| :--- | :--- | :--- | :--- |
| `SyntaxCompat/SafeNavigation` | `<= 2.2` | Flags `&.` calls and safe-navigation operator assignments (`a&.b \|\|= 1`). | — |
| `SyntaxCompat/SquigglyHeredoc` | `<= 2.2` | Flags `<<~` string and command heredocs. | — |
| `SyntaxCompat/NumberedParameters` | `<= 2.6` | Flags `_1`..`_9` numbered block parameters. | — |
| `SyntaxCompat/PatternMatching` | `<= 2.6` / `<= 2.7` | Flags `case ... in` / `in` (`<= 2.6`) and rightward assignment `=>` (`<= 2.7`). | — |
| `SyntaxCompat/EndlessMethod` | `<= 2.7` | Flags Ruby 3.0+ endless method definitions (`def foo = bar`). | Safe (expands to multi-line `def ... end`) |
| `SyntaxCompat/HashValueOmission` | `<= 3.0` | Flags Ruby 3.1+ `{ user: }` shorthand while allowing 2.7+ pattern destructuring. | Safe (`{ user: user }`) |

### `Style/*` — Idiomatic Ruby Style

| Rule | Target Ruby | Description | Auto-Fix |
| :--- | :--- | :--- | :--- |
| `Style/FrozenStringLiteralComment` | `>= 2.3` | Enforces `# frozen_string_literal: true` (`EnforcedStyle: always \| never`). | Safe (inserts/removes magic comment) |
| `Style/RedundantReturn` | All | Flags redundant final single-value `return` in method bodies. | Safe (strips `return`) |

### `Layout/*` — Formatting Hygiene

| Rule | Target Ruby | Description | Auto-Fix |
| :--- | :--- | :--- | :--- |
| `Layout/TrailingWhitespace` | All | Flags trailing spaces/tabs on lines (ignoring multiline string/heredoc interiors). | Safe (removes trailing whitespace) |

### `Performance/*` — Allocation & Traversal Optimizations

| Rule | Target Ruby | Description | Auto-Fix |
| :--- | :--- | :--- | :--- |
| `Performance/Detect` | All | Flags `select`/`find_all` chained with `.first` or `.last` (0-arg). | Safe (`detect` / `reverse.detect`) |
| `Performance/Count` | All | Flags `select`/`reject` chained with `.count`/`.size`/`.length` (0-arg). | Safe (`count` for `select`) |
| `Performance/FlatMap` | All | Flags `map`/`collect` chained with `.flatten(1)`. | Safe (`flat_map`) |

### `Lint/*` — Bug, Syntax & Debug Traps

| Rule | Description | Auto-Fix |
| :--- | :--- | :--- |
| `Lint/Syntax` | Real-time `@ruby/prism` parse errors (always active, non-suppressible). | — |
| `Lint/Debugger` | Flags `binding.pry`, `binding.irb`, `byebug`, `debugger`, and `save_and_open_page`. | Safe (removes standalone statement) |
| `Lint/AssignmentInCondition` | Flags unparenthesized assignments in `if`/`unless`/`while`/`until` conditions. | — |
| `Lint/DuplicateHashKey` | Flags duplicate literal keys in hashes and keyword arguments. | — |
| `Lint/EmptyEnsure` | Flags empty `ensure` blocks. | — |
| `Lint/FloatComparison` | Flags exact `==` / `!=` comparisons against floating-point literals. | — |
| `Lint/RescueException` | Flags `rescue Exception`. | Unsafe (`StandardError`) |

### `Rails/*` — ActiveRecord & Controller Traps

| Rule | Description | Auto-Fix |
| :--- | :--- | :--- |
| `Rails/Output` | Flags `puts`, `p`, `pp`, and `print` calls with arguments inside `app/`. | Unsafe (`Rails.logger.info`) |
| `Rails/FindEach` | Flags void-context `.each` on core ActiveRecord scopes. | Unsafe (`.find_each`) |
| `Rails/Pluck` | Flags `.map { \|x\| x[:col] }` and `.map(&:attr)` / `.collect` on ActiveRecord scopes. | Unsafe (`.pluck(:col)` for `x[:col]`) |
| `Rails/HttpStatus` | Flags numeric HTTP status codes in `render` / `head` inside `app/controllers/`. | Unsafe (symbolic Rack status) |
| `Rails/SaveBang` | Flags unchecked `.save`, `.create`, and `.update` calls in void context. | Unsafe (`.save!`, `.create!`, `.update!`) |

### `Security/*` — High-Risk Calls

| Rule | Target Ruby | Description | Auto-Fix |
| :--- | :--- | :--- | :--- |
| `Security/Eval` | All | Flags `eval` and `Kernel.eval`. | — |
| `Security/YAMLLoad` | `<= 3.0` | Flags unsafe `YAML.load` prior to Psych 4. | Unsafe (`YAML.safe_load`) |
| `Security/MarshalLoad` | All | Flags `Marshal.load` and `Marshal.restore`. | — |

---

## Extension Settings

| Setting | Default | Description |
| :--- | :--- | :--- |
| `prismcop.enable` | `true` | Enable or disable PrismCop real-time linting (scoped per workspace folder). |
| `prismcop.targetRubyVersion` | `null` | Explicit target Ruby version (e.g., `"2.6"`, `"3.2"`, `"3.4"`). Auto-detected when `null`. |
| `prismcop.configPath` | `null` | Optional explicit path to a `.prismcop.yml` or `.rubocop.yml` configuration file. |
| `prismcop.fixAll.includeUnsafe` | `false` | Include `(unsafe)` behavior-changing fixes when running `source.fixAll`. |
| `prismcop.trace.server` | `"off"` | Trace Language Server protocol traffic (`"off"`, `"messages"`, `"verbose"`). |

---

## License

MIT
