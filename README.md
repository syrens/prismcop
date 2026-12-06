# PrismCop

**PrismCop** is a zero-dependency VS Code and Antigravity extension delivering real-time, sub-50ms Ruby and Ruby on Rails static analysis and quick-fixes powered by [`@ruby/prism`](https://github.com/ruby/prism) compiled to WebAssembly.

No local Ruby installation, `rbenv`/`rvm`/`asdf` shims, Bundler environment, or `rubocop` gem is required.

## Features

- **Zero External Runtime:** Runs 100% inside the extension's Node.js Language Server worker using `@ruby/prism` WASM.
- **Multi-Ruby Version Awareness (`2.1` → `3.4+`):** Automatically resolves each workspace folder's target Ruby version in priority order:
  1. `prismcop.targetRubyVersion` setting (scoped per workspace folder)
  2. `.rubocop.yml` (`AllCops.TargetRubyVersion`)
  3. `.ruby-version` or `.tool-versions` (`ruby x.y.z`, including JRuby target mapping)
  4. `Gemfile.lock` (`RUBY VERSION`) or `Gemfile` (`ruby "x.y.z"`)
  5. Default fallback: `3.3`
- **Drop-In RuboCop Compatibility:**
  - Respects `.rubocop.yml` and local `inherit_from` files (such as `.rubocop_todo.yml`), `AllCops: Exclude`, per-cop `Exclude`/`Include` globs, cop/department `Enabled: false`, and `Severity` overrides.
  - Supports inline `# rubocop:disable`, `# rubocop:enable`, and `# rubocop:todo` comments for individual cops, departments (`# rubocop:disable Rails`), and `all`.
- **Safe & Unsafe Quick-Fix Tiers:**
  - `SourceFixAll` (`source.fixAll`) applies only syntax-preserving **safe** fixes by default (`prismcop.fixAll.includeUnsafe: false`) using document-versioned `TextDocumentEdit`s.
  - Behavior-changing **unsafe** fixes remain available on demand via Quick Fix (`Cmd + .` / `Ctrl + .`) clearly labeled `(unsafe)`.

## Included Rules (v0.1.0)

### `SyntaxCompat/*` (Multi-Ruby Compatibility Guards)
- `SyntaxCompat/SafeNavigation` (`<= 2.2`): Flags `&.` calls and operator assignments (`a&.b ||= 1`).
- `SyntaxCompat/SquigglyHeredoc` (`<= 2.2`): Flags `<<~` string and command heredocs.
- `SyntaxCompat/NumberedParameters` (`<= 2.6`): Flags `_1`..`_9` numbered block parameters.
- `SyntaxCompat/PatternMatching` (`<= 2.6` for `case ... in` / `in`, `<= 2.7` for rightward `=>`).
- `SyntaxCompat/EndlessMethod` (`<= 2.7`): Flags Ruby 3.0+ endless method definitions (`def foo = bar`).
- `SyntaxCompat/HashValueOmission` (`<= 3.0`): Flags Ruby 3.1+ `{ user: }` hash shorthand (with safe quick-fix to `{ user: user }`), while allowing Ruby 2.7+ pattern destructuring.

### `Lint/*`
- `Lint/Debugger`: Flags `binding.pry`, `binding.irb`, `byebug`, `debugger`, and `save_and_open_page` (with safe statement-removal quick-fix).
- `Lint/AssignmentInCondition`: Flags unparenthesized assignments in `if`/`unless`/`while`/`until` conditions.
- `Lint/DuplicateHashKey`: Flags duplicate literal keys in hashes and keyword arguments.
- `Lint/EmptyEnsure`: Flags empty `ensure` blocks.
- `Lint/FloatComparison`: Flags exact `==` / `!=` comparisons against floating-point literals.
- `Lint/RescueException`: Flags `rescue Exception` (with unsafe quick-fix to `StandardError`).

### `Rails/*`
- `Rails/Output`: Flags `puts`, `p`, `pp`, and `print` calls with arguments inside `app/` (with unsafe quick-fix to `Rails.logger.info`).
- `Rails/FindEach`: Flags void-context `.each` on core ActiveRecord scopes (with unsafe quick-fix to `.find_each`).
- `Rails/Pluck`: Flags `.map { |x| x[:col] }` (with unsafe quick-fix to `.pluck(:col)`) and `.map(&:attr)` / `.collect { |x| x.attr }` on core ActiveRecord scopes.
- `Rails/HttpStatus`: Flags numeric HTTP status codes in `render` / `head` inside `app/controllers/` (with unsafe quick-fix to symbolic Rack status names).
- `Rails/SaveBang`: Flags unchecked `.save`, `.create`, and `.update` calls in void context (with unsafe quick-fix to bang variants).

### `Security/*`
- `Security/Eval`: Flags `eval` / `Kernel.eval`.
- `Security/YAMLLoad` (`<= 3.0`): Flags unsafe `YAML.load` prior to Psych 4 (with unsafe quick-fix to `YAML.safe_load`).
- `Security/MarshalLoad`: Flags `Marshal.load` and `Marshal.restore`.

## Extension Settings

| Setting | Default | Description |
|---|---|---|
| `prismcop.enable` | `true` | Enable or disable PrismCop real-time linting (per workspace folder). |
| `prismcop.targetRubyVersion` | `null` | Explicit target Ruby version (`"2.6"`, `"3.2"`, `"3.4"`). Auto-detected when `null`. |
| `prismcop.fixAll.includeUnsafe` | `false` | Include unsafe (behavior-changing) fixes when running `source.fixAll`. |
| `prismcop.trace.server` | `"off"` | Trace LSP traffic (`"off"`, `"messages"`, `"verbose"`). |

## License

MIT
