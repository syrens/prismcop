# PrismCop

**Zero-dependency Ruby & Rails linter, save-time auto-fixer, and code navigation for VS Code, Antigravity, and CI—powered by `@ruby/prism` WebAssembly.** Runs completely in Node.js with no local Ruby, `rbenv`/`rvm`/`asdf`, Bundler, or `rubocop` gem required.

![PrismCop In Action](docs/images/preview.jpeg)

## Why PrismCop?

- **Zero Host Dependencies:** Runs 100% in Node.js via `@ruby/prism` WASM—ideal for Docker-only workflows, Windows, and low-spec machines.
- **RuboCop-Compatible Linting & Auto-Fix:** 86 cops across 11 departments, `.prismcop.yml`/`.rubocop.yml` + safe `inherit_from`, `.prismcop_todo.yml` baseline generator, safe/unsafe quick-fixes, `Format Document`, and an interactive Status Bar Quick-Pick menu with **Show Effective Config**.
- **Zero-Dependency Navigation & Refactoring:** `Cmd + Click` Go to Definition (including `delegate` jump-through, `config/routes.rb` helpers, `ActiveSupport::Concern` MRO, `db/schema.rb` columns, and Rails views/partials), rich Hover popovers (ActiveRecord model schema cards, delegation breadcrumbs, YARD tags, lazy source body previews, visibility badges, and clickable links), Find All References (`Shift + F12`), Safe Rename (`F2`), AST Block Toggle (`{ ... } ↔ do ... end`), Guard Clause Toggle, Flip `if` ↔ `unless`, Workspace Symbols (`Cmd + T`), and Outline.
- **Featherweight & Fast:** Persistent disk cache (`<150ms` warm boot), `stat`-only incremental reconciliation, time-sliced CPU scheduling, and `*_spec.rb` skipped in background scans by default.
- **Multi-Ruby (`2.1.5`–`4.1+`) & Multi-Rails (`3.2`–`8.x`):** Automatic per-project version and root discovery—even across multiple apps open in a single window.
- **Built-In Mentorship:** Clickable cop codes open concise Bad-vs-Good guides under [`docs/cops/`](docs/cops/).

## Quick Start (30 Seconds)

1. Install **PrismCop** (`syrens.prismcop`) from Open VSX / VS Code Marketplace, or via **Install from VSIX...**.
2. Open any `.rb`, `.rake`, `Gemfile`, `Rakefile`, `.ru`, or `.gemspec` file—diagnostics, navigation, and Outline appear immediately.
3. Press `Cmd + .` (`Ctrl + .`) for preferred quick-fixes (or inline disable), and optionally enable safe auto-fixes on save in `settings.json`:

```json
{
  "editor.codeActionsOnSave": {
    "source.fixAll": "explicit"
  }
}
```

> **Tip:** Click `PrismCop: ✓` in the Status Bar for one-click actions (Safe Auto-Fix, Generate `.prismcop_todo.yml` Baseline, Show Effective Config, Toggle Lint Mode, Toggle Code Navigation for Ruby LSP/Solargraph users, Rebuild Symbol Index, or Restart Server), or press `Cmd + .` on `{`/`do`/`if`/`unless` for AST refactors.

## Included Rules (86 Cops / 11 Departments)

| Department               | Count | What It Catches                                                                        |
| :----------------------- | :---: | :------------------------------------------------------------------------------------- |
| `Rails/*`                |  27   | ActiveRecord traps (`PluckInWhere`, `ReversibleMigration`, `StrongParametersExpect`, `SqlInjection`, `FindEach`, `FindBy`, `FindByOrAssignmentMemoization`, `Pluck`, `WhereExists`, `WhereNot`, `DuplicateAssociation`), `RedirectBackOrTo`, `MultipleRoutePaths`, `NegateInclude`, XSS, timezones |
| `Lint/*`                 |  25   | Real-time `Lint/Syntax`, debuggers, bare/redundant disable comments, Ruby 4 deprecations (`ObjectSpaceId2Ref`, `ToSetArguments`, `Ruby2Keywords`), ambiguous assignments, safe-navigation chains, return in void context, duplicate branches/methods, shadowing, unused args/vars, `rescue Exception` |
| `SyntaxCompat/*`         |   9   | Ruby `2.1`–`3.4` syntax incompatibilities (`&.`, `<<~`, `_1`, pattern matching, `def f = x`, `{ a: }`, `&`/`*`/`**` forwarding, `it`) |
| `Style/*`                |   6   | `frozen_string_literal`, hash rockets, guard clauses, redundant `return`, docs         |
| `Security/*`             |   6   | Dynamic `eval`, unsafe `open`/`URI.open`/`IO.*`, `JSON.load`, `YAML.load` (`<= 3.0`), `Marshal.load` |
| `Naming/*`               |   4   | `snake_case` methods, `CamelCase` classes, `SCREAMING_SNAKE` constants, `is_`/`has_`?  |
| `Performance/*`          |   4   | `select.first` → `detect`, `select.count` → `count`, `map.flatten(1)` → `flat_map`, `map.compact` → `filter_map` |
| `Layout/*`               |   2   | Trailing whitespace (heredoc-aware) and final newline hygiene                          |
| `Bundler/*`, `Gemspec/*` |   2   | Duplicate `gem` declarations and missing `required_ruby_version`                       |
| `Metrics/*`              |   1   | Method cyclomatic complexity (`Max: 10`)                                               |

See [docs/RULES.md](docs/RULES.md) for the full 86-cop matrix, Ruby/Rails version compatibility, and mentorship guides.

## Zero-Ruby CLI

Build `dist/cli.js` from a local checkout (or via Docker: `docker compose run --rm dev npm run build`) and run directly with Node.js or link onto `PATH`:

```bash
npm run build
node /path/to/prismcop/dist/cli.js .   # or run `npm link` once to use `prismcop`

prismcop .                             # Scan workspace (SHA-256 cached + auto-parallel)
prismcop --auto-gen-config             # Baseline legacy repo into .prismcop_todo.yml
prismcop --auto-correct app/           # Apply safe auto-fixes in-place
prismcop --format sarif . > prismcop.sarif # SARIF 2.1.0 for GitHub Code Scanning
prismcop --format compact .                # Single-line output for agents & problem matchers
prismcop --format github .                 # GitHub Actions annotations
```

See [docs/CLI.md](docs/CLI.md) for all flags, `--stdin`/`--format json`/`--parallel` examples, and exit codes.

## Common Settings

| Setting                        | Default | Description                                                                            |
| :----------------------------- | :-----: | :------------------------------------------------------------------------------------- |
| `prismcop.autocorrect`         | `true`  | Apply auto-corrections automatically on save (`willSaveWaitUntil`).                    |
| `prismcop.safeAutocorrect`     | `true`  | Restrict save-time fixes to safe auto-corrections (`false` includes unsafe fixes).     |
| `prismcop.lintMode`            | `false` | Run only critical `Lint/*` and `Security/*` cops.                                      |
| `prismcop.navigation.enabled`  | `true`  | Enable Go-to-Definition, Hover links, Find All References, Safe Rename, and Workspace Symbols (`false` for Ruby LSP). |
| `prismcop.navigation.indexTests` | `false` | Index `*_spec.rb`/`*_test.rb` in background walks (`spec/support/**` always indexed). |
| `prismcop.targetRubyVersion`   | `null`  | Explicit Ruby version (e.g., `"2.6"`, `"3.2"`, `"4.0"`); auto-detected when `null`.    |
| `prismcop.targetRailsVersion`  | `null`  | Explicit Rails version (e.g., `"3.2"`, `"5.2"`, `"8.0"`); auto-detected when `null`.   |

<details>
<summary>Advanced Settings</summary>

| Setting                             | Default | Description                                                               |
| :---------------------------------- | :-----: | :------------------------------------------------------------------------ |
| `prismcop.enable`                   | `true`  | Enable or disable real-time linting (scoped per workspace folder).        |
| `prismcop.configPath`               | `null`  | Explicit path to a `.prismcop.yml` or `.rubocop.yml` configuration file.  |
| `prismcop.fixAll.includeUnsafe`     | `false` | Include `(unsafe)` fixes when running `source.fixAll`.                    |
| `prismcop.navigation.hover.enabled` | `true`  | Show hover popovers with signatures, lazy docs, and `file://` links.      |
| `prismcop.navigation.maxFiles`      | `5000`  | Maximum `.rb` files indexed per project root for navigation.              |
| `prismcop.trace.server`             | `"off"` | Trace Language Server traffic (`"off"`, `"messages"`, `"verbose"`).       |

</details>

## Attribution & License

PrismCop is an independent community project inspired by [RuboCop](https://rubocop.org/) and the [Ruby](https://rubystyle.guide/) / [Rails](https://rails.rubystyle.guide/) Style Guides (not affiliated with the RuboCop team). Parsing is powered by [`@ruby/prism`](https://github.com/ruby/prism) (MIT).

MIT License.
