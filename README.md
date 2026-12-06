# PrismCop

**Zero-dependency, sub-50ms Ruby and Ruby on Rails static analysis and quick-fixes for VS Code and Antigravity—powered by `@ruby/prism` compiled to WebAssembly.**

No local Ruby installation, `rbenv`/`rvm`/`asdf` shims, Bundler environment, or `rubocop` gem required.

---

## Key Features

* **Zero External Runtime:** Runs 100% inside the extension's Node.js Language Server worker via `@ruby/prism` WASM—instant diagnostics even in Dockerized workflows or environments without Ruby installed.
* **Multi-Ruby Version Awareness (`2.1` → `3.4+`):** Automatically resolves each workspace folder's target Ruby version in priority order:
  1. `prismcop.targetRubyVersion` setting *(scoped per workspace folder)*
  2. `.rubocop.yml` (`AllCops.TargetRubyVersion`)
  3. `.ruby-version` or `.tool-versions` (`ruby x.y.z`, including JRuby target mapping)
  4. `Gemfile.lock` (`RUBY VERSION`) or `Gemfile` (`ruby "x.y.z"`)
  5. Default fallback: `3.3`
* **Drop-In RuboCop Compatibility:**
  * Respects `.rubocop.yml` and local `inherit_from` files (e.g., `.rubocop_todo.yml`), `AllCops: Exclude`, per-cop `Exclude`/`Include` globs, cop/department `Enabled: false`, and `Severity` overrides.
  * Honors inline `# rubocop:disable`, `# rubocop:enable`, and `# rubocop:todo` comments for individual cops, departments (`# rubocop:disable Rails`), and `all`.
* **Safe & Unsafe Quick-Fix Tiers:**
  * **`source.fixAll`** applies only syntax-preserving safe fixes by default (`prismcop.fixAll.includeUnsafe: false`) using document-versioned `TextDocumentEdit`s.
  * Behavior-changing fixes remain available on demand via **Quick Fix** (`Cmd + .` / `Ctrl + .`), clearly labeled `(unsafe)`.

---

## Quick Start

1. Install **PrismCop** from the Extensions marketplace (or via **Install from VSIX...**).
2. Open any `.rb`, `.rake`, `Gemfile`, or `.gemspec` file—diagnostics appear immediately on keystroke.
3. Press `Cmd + .` (`Ctrl + .` on Windows/Linux) on any highlighted offense to apply a quick-fix, or enable safe auto-fixes on save in `settings.json`:

```json
{
  "editor.codeActionsOnSave": {
    "source.fixAll": "explicit"
  }
}
```

---

## Included Rules (`v0.1.0`)

### `SyntaxCompat/*` — Multi-Ruby Compatibility Guards

| Rule | Target Ruby | Description | Auto-Fix |
| :--- | :--- | :--- | :--- |
| `SyntaxCompat/SafeNavigation` | `<= 2.2` | Flags `&.` calls and safe-navigation operator assignments (`a&.b \|\|= 1`). | — |
| `SyntaxCompat/SquigglyHeredoc` | `<= 2.2` | Flags `<<~` string and command heredocs. | — |
| `SyntaxCompat/NumberedParameters` | `<= 2.6` | Flags `_1`..`_9` numbered block parameters. | — |
| `SyntaxCompat/PatternMatching` | `<= 2.6` / `<= 2.7` | Flags `case ... in` / `in` (`<= 2.6`) and rightward assignment `=>` (`<= 2.7`). | — |
| `SyntaxCompat/EndlessMethod` | `<= 2.7` | Flags Ruby 3.0+ endless method definitions (`def foo = bar`). | — |
| `SyntaxCompat/HashValueOmission` | `<= 3.0` | Flags Ruby 3.1+ `{ user: }` shorthand while allowing 2.7+ pattern destructuring. | Safe (`{ user: user }`) |

### `Lint/*` — Bug & Debug Traps

| Rule | Description | Auto-Fix |
| :--- | :--- | :--- |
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
| `prismcop.fixAll.includeUnsafe` | `false` | Include `(unsafe)` behavior-changing fixes when running `source.fixAll`. |
| `prismcop.trace.server` | `"off"` | Trace Language Server protocol traffic (`"off"`, `"messages"`, `"verbose"`). |

---

## License

MIT
