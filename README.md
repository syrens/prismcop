# PrismCop

**Zero-dependency, sub-50ms, RuboCop-compatible Ruby and Ruby on Rails static analysis, mentorship guardrails, symbol outline, CLI, and quick-fixes for VS Code, Antigravity, and CI pipelines—powered by `@ruby/prism` compiled to WebAssembly.**

Inspired by [RuboCop](https://rubocop.org/) and the community Ruby & Rails Style Guides—with no local Ruby installation, `rbenv`/`rvm`/`asdf` shims, Bundler environment, or `rubocop` gem required.

---

## Key Features

![PrismCop In Action](docs/images/preview.jpeg)

- **Zero External Runtime (Editor + CI):** Runs 100% in Node.js via `@ruby/prism` WASM—identical diagnostics and safe auto-fixes inside VS Code/Antigravity and headless CI pipelines via the standalone `prismcop` CLI.
- **Save-Time Code Analyzer, Formatter & Status Bar (RuboCop-Compatible Workflow):** Automatically applies multi-pass auto-corrections on save (`prismcop.autocorrect`, `prismcop.safeAutocorrect`), implements LSP `textDocument/formatting` (**Format Document** / `editor.formatOnSave`), supports fast critical-only `prismcop.lintMode` (`Lint/*` + `Security/*`), and shows live file status in the editor Status Bar (`PrismCop: ✓` / `PrismCop: ⚠ N`).
- **Rails & Ruby Mentorship Guardrails with Bad-vs-Good Docs:** Catches missing documentation, XSS/mass-assignment/injection traps, N+1 and memory-spike ActiveRecord anti-patterns, and timezone/validation pitfalls—with clickable LSP `codeDescription` links pointing directly to concise **Why This Matters / Bad / Good** reference guides under [`docs/cops/`](docs/cops/).
- **Zero-Dependency Document Symbol Outline (`textDocument/documentSymbol`):** Native Outline and Breadcrumbs navigation for Ruby modules, classes (with superclass details), instance/singleton methods (with parameter signatures), and Rails DSL declarations (`scope`, `before_action`, `after_action`, `around_action`, `has_many`, `has_one`, `belongs_to`, `validates`, `validate`) using the already-parsed Prism AST.
- **Fast Incremental & Multi-Core CLI:** Built-in SHA-256 content-hash cache (`.prismcop_cache`) and `node:worker_threads` parallel scanning (auto-enabled at `>= 32` uncached files, up to 8 workers) with zero extra dependencies.
- **Real-Time Syntax Error Diagnostics (`Lint/Syntax`):** Surfaces `@ruby/prism` parse errors (unclosed `def`/`class`/`module`/blocks, malformed expressions) immediately on keystroke without crashing the rule runner.
- **Multi-Ruby (`2.1.5` → `4.0+`) & Multi-Rails (`3.2` → `8.x`) Per-Project Version Awareness:**
  - Supports both Multi-Root Workspaces and **single-window multi-project folders** via upward per-file root discovery (`findProjectRoot`), per-project config caching, Windows backslash/drive URI normalization, and live watching of `.prismcop.yml`, `.prismcop_todo.yml`, `.rubocop.yml`, `.ruby-version`, and `Gemfile.lock`.
  - Resolves `TargetRubyVersion` (`2.1` through `4.0+`) in priority order: `prismcop.targetRubyVersion` / `--target-ruby-version` → `.prismcop.yml`/`.rubocop.yml` (`AllCops.TargetRubyVersion`) → `.ruby-version`/`.tool-versions` → `Gemfile.lock`/`Gemfile` → fallback `3.3`.
  - Resolves `TargetRailsVersion` (`3.2` through `8.x`) in priority order: `prismcop.targetRailsVersion` / `--target-rails-version` → `.prismcop.yml`/`.rubocop.yml` (`AllCops.TargetRailsVersion`) → `Gemfile.lock` (`rails`/`railties`/`activerecord`) → `Gemfile`.
  - Automatically skips version-incompatible cops unless explicitly forced via `--only`, and ignores unknown third-party RuboCop keys (such as `RSpec/*` or `FactoryBot/*`) cleanly with zero warnings.
- **Drop-In RuboCop Compatibility & Legacy Onboarding:**
  - Walks upward for `.prismcop.yml` (preferred) or `.rubocop.yml` (stopping cleanly at `.git` boundaries), plus explicit `prismcop.configPath` / `--config`.
  - Supports local `inherit_from` (single path or array, cycle-safe, deduplicated `Exclude` union merging) and **`npx prismcop --auto-gen-config`** to baseline legacy repositories into `.prismcop_todo.yml` in one command.
  - Excludes `vendor/**`, `node_modules/**`, `tmp/**`, `log/**`, `db/schema.rb`, `bin/**`, and `.git/**` by default.
  - Honors inline `# rubocop:disable` and `# prismcop:disable` (`enable` and `todo` variants) for cops, departments, and `all` (`Lint/Syntax` is always non-suppressible).
- **Preferred Quick-Fix Ordering, Safe/Unsafe Tiers & Restart Command:**
  - Primary safe auto-fixes are marked `isPreferred: true` and always ordered first ahead of unsafe fixes and **`Disable <Cop/Name> for this line`** actions.
  - **`source.fixAll`** and CLI **`--auto-correct`** apply only syntax-preserving safe fixes by default (`prismcop.fixAll.includeUnsafe: false`) using document-versioned `TextDocumentEdit`s.
  - Behavior-changing fixes remain available via **Quick Fix** (`Cmd + .` / `Ctrl + .`), clearly labeled `(unsafe)`.
  - Run **`PrismCop: Restart Server`** (`prismcop.restartServer`) from the Command Palette anytime to cleanly restart the language server and refresh the Status Bar.

---

## Quick Start (Editor)

1. Install **PrismCop** from the Extensions marketplace / Open VSX (`syrens.prismcop`) or via **Install from VSIX...**.
2. Open any `.rb`, `.rake`, `Gemfile`, `Rakefile`, `.ru`, or `.gemspec` file—diagnostics and the Outline view appear immediately.
3. Hover or click a diagnostic's cop code to open its Bad-vs-Good guide, press `Cmd + .` (`Ctrl + .` on Windows/Linux) to apply a quick-fix or disable it for the current line, or enable safe auto-fixes on save in `settings.json`:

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
# Scan the current workspace with RuboCop-style ^^^ caret frames (cached + auto-parallel)
npx prismcop .

# Baseline a legacy repository into .prismcop_todo.yml and wire .prismcop.yml
npx prismcop --auto-gen-config

# Apply safe auto-fixes in-place
npx prismcop --auto-correct app/

# Force 4 worker threads without reading/writing the cache
npx prismcop --no-cache --parallel 4 app/

# Output GitHub Actions annotations (auto-enabled when GITHUB_ACTIONS=true)
npx prismcop --format github .

# Output RuboCop-compatible JSON
npx prismcop --format json app/

# Lint from stdin
cat app/models/user.rb | npx prismcop --stdin app/models/user.rb
```

### CLI Flags

| Flag                     | Alias | Values / Default                                    | Description                                                                                                       |
| :----------------------- | :---- | :-------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------- |
| `[paths...]`             | —     | Default: `.`                                        | Files or directories to scan (`.rb`, `.rake`, `Gemfile`, `Rakefile`, `.ru`, `.gemspec`).                          |
| `--format`               | `-f`  | `text` \| `json` \| `github` (default: `text`)      | Output formatter. Auto-switches to `github` when `GITHUB_ACTIONS=true` and `-f` is omitted.                       |
| `--auto-correct`         | `-a`  | Boolean (`false`)                                   | Apply safe auto-fixes in-place to scanned files (automatically bypasses cache).                                   |
| `--auto-gen-config`      | —     | Boolean (`false`)                                   | Scan ignoring existing `.prismcop_todo.yml`, generate `.prismcop_todo.yml`, and wire `inherit_from` in `.prismcop.yml`. |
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
| `--version`              | `-v`  | —                                                   | Print `PrismCop v0.3.1` and exit `0`.                                                                             |
| `--help`                 | `-h`  | —                                                   | Print CLI usage and exit `0`.                                                                                     |

**Exit Codes:** `0` (clean / all offenses resolved), `1` (unfixed offenses at or above `--fail-level`), `2` (invalid CLI args, unreadable path, or malformed YAML config).

---

## Ruby (`2.1.5`–`4.0+`) & Rails (`3.2`–`8.x`) Compatibility Matrix

| Target Version        | Automatically Enabled / Gated Behavior                                                                                                                                                                                                                                              |
| :-------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Ruby `2.1`–`2.2`**  | Enables `SyntaxCompat/SafeNavigation`, `SyntaxCompat/SquigglyHeredoc`, `SyntaxCompat/NumberedParameters`, `SyntaxCompat/PatternMatching`, `SyntaxCompat/EndlessMethod`, `SyntaxCompat/HashValueOmission`, `Security/YAMLLoad`. Skips `Style/FrozenStringLiteralComment` (`>= 2.3`). |
| **Ruby `2.3`–`2.6`**  | Enables `Style/FrozenStringLiteralComment` (`>= 2.3`), `SyntaxCompat/NumberedParameters`, `SyntaxCompat/PatternMatching`, `SyntaxCompat/EndlessMethod`, `SyntaxCompat/HashValueOmission`, `Security/YAMLLoad`.                                                                      |
| **Ruby `2.7`–`3.0`**  | Enables `SyntaxCompat/EndlessMethod` (`<= 2.7`), `SyntaxCompat/HashValueOmission` (`<= 3.0`), `Security/YAMLLoad` (`<= 3.0`).                                                                                                                                                       |
| **Ruby `3.1`–`4.0+`** | All modern Ruby `3.x`/`4.0+` syntax (`it`, `&` forwarding, endless methods, pattern matching) accepted with zero false compatibility warnings; Psych 4 `YAML.load` safe by default (`Security/YAMLLoad` skipped).                                                                   |
| **Rails `3.2`**       | Skips `Rails/PermitAllParameters` (`>= 4.0`), `Rails/EnumHash` (`>= 4.1`), and `Rails/HttpPositionalArguments` (`>= 5.0`).                                                                                                                                                          |
| **Rails `4.0`–`4.2`** | Enables `Rails/PermitAllParameters` (`>= 4.0`) and `Rails/EnumHash` (`>= 4.1`); skips `Rails/HttpPositionalArguments` (`>= 5.0`).                                                                                                                                                   |
| **Rails `5.0`–`8.x`** | Enables full `Rails/*` suite including `Rails/HttpPositionalArguments` and `Rails/EnumHash` (supporting both keyword `enum status: [...]` and Rails 7+/8 positional `enum :status, [...]`).                                                                                         |

---

## Included Rules (`v0.3.1` — 59 Total Cops across 11 Departments: 58 Rules + `Lint/Syntax`)

### `SyntaxCompat/*` — Multi-Ruby Compatibility Guards (6)

| Rule                              | Target Ruby         | Description                                                                      | Auto-Fix                                   |
| :-------------------------------- | :------------------ | :------------------------------------------------------------------------------- | :----------------------------------------- |
| `SyntaxCompat/SafeNavigation`     | `<= 2.2`            | Flags `&.` calls and safe-navigation operator assignments (`a&.b \|\|= 1`).      | —                                          |
| `SyntaxCompat/SquigglyHeredoc`    | `<= 2.2`            | Flags `<<~` string and command heredocs.                                         | —                                          |
| `SyntaxCompat/NumberedParameters` | `<= 2.6`            | Flags `_1`..`_9` numbered block parameters.                                      | —                                          |
| `SyntaxCompat/PatternMatching`    | `<= 2.6` / `<= 2.7` | Flags `case ... in` / `in` (`<= 2.6`) and rightward assignment `=>` (`<= 2.7`).  | —                                          |
| `SyntaxCompat/EndlessMethod`      | `<= 2.7`            | Flags Ruby 3.0+ endless method definitions (`def foo = bar`).                    | Safe (expands to multi-line `def ... end`) |
| `SyntaxCompat/HashValueOmission`  | `<= 3.0`            | Flags Ruby 3.1+ `{ user: }` shorthand while allowing 2.7+ pattern destructuring. | Safe (`{ user: user }`)                    |

### `Style/*` — Idiomatic Ruby & Documentation (6)

| Rule                               | Target Ruby | Description                                                                                                                                    | Auto-Fix                                                         | Guide                                            |
| :--------------------------------- | :---------- | :--------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------- | :----------------------------------------------- |
| `Style/FrozenStringLiteralComment` | `>= 2.3`    | Enforces `# frozen_string_literal` magic comment (`EnforcedStyle: always \| always_true \| never`).                                            | Safe (insert/remove); Unsafe (`false` → `true` in `always_true`) | —                                                |
| `Style/RedundantReturn`            | All         | Flags redundant final single-value `return` in method bodies.                                                                                  | Safe (strips `return`)                                           | —                                                |
| `Style/HashSyntax`                 | All         | Flags Ruby 1.8 hash rockets (`:foo => bar`) for valid symbol identifiers.                                                                      | Safe (`foo: bar`)                                                | [Guide](docs/cops/style/hash_syntax.md)          |
| `Style/GuardClause`                | All         | Flags methods whose entire body is wrapped in a single `if`/`unless` block without `else`.                                                     | —                                                                | [Guide](docs/cops/style/guard_clause.md)         |
| `Style/Documentation`              | All         | Flags undocumented top-level classes/modules (auto-skips tests, migrations, config, Rails base subclasses, and documented namespace wrappers). | —                                                                | [Guide](docs/cops/style/documentation.md)        |
| `Style/DocumentationMethod`        | All         | Flags undocumented public methods in `app/services/**`, `app/operations/**`, and `app/queries/**` (exempts `initialize`).                      | —                                                                | [Guide](docs/cops/style/documentation_method.md) |

### `Layout/*` — Formatting Hygiene (2)

| Rule                        | Target Ruby | Description                                                                                                                  | Auto-Fix                                            | Guide                                             |
| :-------------------------- | :---------- | :--------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------- | :------------------------------------------------ |
| `Layout/TrailingWhitespace` | All         | Flags trailing spaces/tabs on lines (ignoring multiline string/heredoc interiors while still flagging heredoc opener lines). | Safe (removes trailing whitespace)                  | —                                                 |
| `Layout/TrailingEmptyLines` | All         | Ensures non-empty files end with exactly one trailing newline (`\n`).                                                        | Safe (adds missing / trims extra trailing newlines) | [Guide](docs/cops/layout/trailing_empty_lines.md) |

### `Performance/*` — Allocation & Traversal Optimizations (3)

| Rule                  | Target Ruby | Description                                                              | Auto-Fix                                                                 |
| :-------------------- | :---------- | :----------------------------------------------------------------------- | :----------------------------------------------------------------------- |
| `Performance/Detect`  | All         | Flags `select`/`find_all` chained with `.first` or `.last` (0-arg).      | Safe (`detect` for `.first`); Unsafe (`reverse_each.detect` for `.last`) |
| `Performance/Count`   | All         | Flags `select`/`reject` chained with `.count`/`.size`/`.length` (0-arg). | Safe (`count` for `select`)                                              |
| `Performance/FlatMap` | All         | Flags `map`/`collect` chained with `.flatten(1)`.                        | Safe (`flat_map`)                                                        |

### `Lint/*` — Bug, Unused Code, Syntax & Debug Traps (15)

| Rule                         | Description                                                                                                                    | Auto-Fix                                                                 | Guide                                              |
| :--------------------------- | :----------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------- | :------------------------------------------------- |
| `Lint/Syntax`                | Real-time `@ruby/prism` parse errors (always active, non-suppressible).                                                        | —                                                                        | —                                                  |
| `Lint/Debugger`              | Flags `binding.pry`, `binding.irb`, `byebug`, `debugger`, and `save_and_open_page`.                                            | Safe (removes standalone statement)                                      | [Guide](docs/cops/lint/debugger.md)                |
| `Lint/AssignmentInCondition` | Flags unparenthesized assignments in `if`/`unless`/`while`/`until` conditions.                                                 | —                                                                        | [Guide](docs/cops/lint/assignment_in_condition.md) |
| `Lint/DuplicateHashKey`      | Flags duplicate literal keys in hashes and keyword arguments.                                                                  | —                                                                        | —                                                  |
| `Lint/DuplicateMethods`      | Flags duplicate `def` definitions (separating instance vs. singleton methods) in the same class/module scope.                  | —                                                                        | [Guide](docs/cops/lint/duplicate_methods.md)       |
| `Lint/EmptyEnsure`           | Flags empty `ensure` blocks.                                                                                                   | —                                                                        | —                                                  |
| `Lint/FloatComparison`       | Flags exact `==` / `!=` comparisons against floating-point literals.                                                           | —                                                                        | —                                                  |
| `Lint/PredicateReturn`       | Flags predicate methods (`def foo?`) returning non-boolean literals and pure boolean methods (`def foo`) missing a `?` suffix. | —                                                                        | [Guide](docs/cops/lint/predicate_return.md)        |
| `Lint/RescueException`       | Flags `rescue Exception` and `rescue ::Exception` (exempts explicit bare `raise` re-raises).                                   | Unsafe (`StandardError`)                                                 | [Guide](docs/cops/lint/rescue_exception.md)        |
| `Lint/SuppressedException`   | Flags empty `rescue` blocks (without an explanatory comment) and inline `expr rescue nil`.                                     | —                                                                        | [Guide](docs/cops/lint/suppressed_exception.md)    |
| `Lint/UnreachableCode`       | Flags statements after unconditional `return`, `raise`, `break`, or `next`.                                                    | —                                                                        | [Guide](docs/cops/lint/unreachable_code.md)        |
| `Lint/UnusedMethodArgument`  | Flags unused method parameters (skipping empty bodies, forwarding `super`, and `_`-prefixed names).                            | Safe (prefixes `_` on positional/rest/block args); Unsafe (keyword args) | [Guide](docs/cops/lint/unused_method_argument.md)  |
| `Lint/UnusedBlockArgument`   | Flags unused block parameters (`\|x\|`) (skipping empty bodies and `_`-prefixed names).                                        | Safe (prefixes `_`)                                                      | [Guide](docs/cops/lint/unused_block_argument.md)   |
| `Lint/UselessAssignment`     | Flags local variable assignments never read before scope exit or reassignment.                                                 | —                                                                        | [Guide](docs/cops/lint/useless_assignment.md)      |
| `Lint/Void`                  | Flags pure literals, variable reads, and non-mutating binary expressions used in void context.                                 | —                                                                        | [Guide](docs/cops/lint/void.md)                    |

### `Rails/*` — ActiveRecord, Security, Performance & Correctness (16)

| Rule                              | Target Rails | Description                                                                                                              | Auto-Fix                                                                                             | Guide                                                     |
| :-------------------------------- | :----------- | :----------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------- | :-------------------------------------------------------- |
| `Rails/Output`                    | All          | Flags `puts`, `p`, `pp`, and `print` calls with arguments inside `app/`.                                                 | Unsafe (`Rails.logger.info`)                                                                         | —                                                         |
| `Rails/OutputSafety`              | All          | Flags `.html_safe` and `raw(...)` XSS sinks.                                                                             | —                                                                                                    | [Guide](docs/cops/rails/output_safety.md)                 |
| `Rails/PermitAllParameters`       | `>= 4.0`     | Flags `.permit!` mass-assignment bypasses.                                                                               | —                                                                                                    | [Guide](docs/cops/rails/permit_all_parameters.md)         |
| `Rails/FindEach`                  | All          | Flags `.all.each { ... }` and `.where(...).each { ... }` on ActiveRecord scopes.                                         | Safe (`.all.each` → `.find_each`); Unsafe (`.where(...).each`)                                       | [Guide](docs/cops/rails/find_each.md)                     |
| `Rails/Pluck`                     | All          | Flags `.map(&:attr)`, `.map { \|x\| x.attr }`, and `.map { \|x\| x[:col] }` on ActiveRecord scopes.                      | Unsafe (`.pluck(:attr)`)                                                                             | [Guide](docs/cops/rails/pluck.md)                         |
| `Rails/WhereExists`               | All          | Flags `.where(...).exists?`, `.where(...).any?`, and `.where(...).present?`.                                             | Safe (Hash/Array `.where(...).exists?` → `.exists?(...)`); Unsafe (multi-arg SQL → `exists?([...])`) | [Guide](docs/cops/rails/where_exists.md)                  |
| `Rails/HttpPositionalArguments`   | `>= 5.0`     | Flags Rails 4-style positional hash args in HTTP test helpers (`get`, `post`, etc.) in `spec/**/*` and `test/**/*`.      | Safe (`params: { ... }`, `headers: { ... }`)                                                         | [Guide](docs/cops/rails/http_positional_arguments.md)     |
| `Rails/HttpStatus`                | All          | Flags numeric HTTP status codes in `render` / `head` inside `app/controllers/`.                                          | Unsafe (symbolic Rack status)                                                                        | —                                                         |
| `Rails/SaveBang`                  | All          | Flags unchecked `.save`, `.create`, and `.update` calls in services, jobs, workers, and operations.                      | Unsafe (`.save!`, `.create!`, `.update!`)                                                            | [Guide](docs/cops/rails/save_bang.md)                     |
| `Rails/SkipsModelValidations`     | All          | Flags `update_all`, `update_column`, `update_columns`, `delete_all`, `toggle!`, `touch`, `increment!`, and `decrement!`. | —                                                                                                    | [Guide](docs/cops/rails/skips_model_validations.md)       |
| `Rails/TimeZone`                  | All          | Flags `Time.now` (0-arg), `Date.today`, and `Time.parse(...)` (without block) outside plain-Ruby root files.             | Safe (`Time.current`, `Date.current`, `Time.zone.parse`)                                             | [Guide](docs/cops/rails/time_zone.md)                     |
| `Rails/EnvironmentVariableAccess` | All          | Flags direct `ENV[...]` and `ENV.fetch(...)` reads in `app/{models,controllers,services,jobs}/**`.                       | —                                                                                                    | [Guide](docs/cops/rails/environment_variable_access.md)   |
| `Rails/HasManyOrHasOneDependent`  | All          | Flags `has_many` / `has_one` associations missing `dependent:` in `app/models/**` (exempts `through:`).                  | —                                                                                                    | [Guide](docs/cops/rails/has_many_or_has_one_dependent.md) |
| `Rails/Blank`                     | All          | Flags `!x.present?` in favor of `x.blank?`.                                                                              | Safe (`x.blank?`)                                                                                    | [Guide](docs/cops/rails/blank.md)                         |
| `Rails/Present`                   | All          | Flags `!x.blank?` in favor of `x.present?`.                                                                              | Safe (`x.present?`)                                                                                  | [Guide](docs/cops/rails/present.md)                       |
| `Rails/EnumHash`                  | `>= 4.1`     | Flags array-backed ActiveRecord `enum` definitions in `app/models/**` in favor of explicit hash mappings.                | —                                                                                                    | [Guide](docs/cops/rails/enum_hash.md)                     |

### `Security/*` — High-Risk Calls (4)

| Rule                   | Target Ruby | Description                                                                                                  | Auto-Fix                  | Guide                               |
| :--------------------- | :---------- | :----------------------------------------------------------------------------------------------------------- | :------------------------ | :---------------------------------- |
| `Security/Eval`        | All         | Flags string/dynamic `eval`, `binding.eval`, `instance_eval`, and `class_eval` calls (allowing block forms). | —                         | [Guide](docs/cops/security/eval.md) |
| `Security/Open`        | All         | Flags `open` and `URI.open` with dynamic or leading-pipe inputs (command/SSRF risk).                         | —                         | [Guide](docs/cops/security/open.md) |
| `Security/YAMLLoad`    | `<= 3.0`    | Flags unsafe `YAML.load` prior to Psych 4.                                                                   | Unsafe (`YAML.safe_load`) | —                                   |
| `Security/MarshalLoad` | All         | Flags `Marshal.load` and `Marshal.restore`.                                                                  | —                         | —                                   |

### `Naming/*` — Ruby Naming Conventions (4)

| Rule                             | Description                                                                                                  | Auto-Fix | Guide                                                    |
| :------------------------------- | :----------------------------------------------------------------------------------------------------------- | :------- | :------------------------------------------------------- |
| `Naming/MethodName`              | Flags `def` method names not in `snake_case` (allowing operator methods).                                    | —        | [Guide](docs/cops/naming/method_name.md)                 |
| `Naming/ClassAndModuleCamelCase` | Flags `class`/`module` names containing underscores (`_`).                                                   | —        | [Guide](docs/cops/naming/class_and_module_camel_case.md) |
| `Naming/ConstantName`            | Flags constant assignments not in `SCREAMING_SNAKE_CASE` (allowing `CamelCase` class/module/struct aliases). | —        | [Guide](docs/cops/naming/constant_name.md)               |
| `Naming/PredicatePrefix`         | Flags predicate methods prefixed with `is_`, `has_`, or `have_` ending in `?`.                               | —        | [Guide](docs/cops/naming/predicate_prefix.md)            |

### `Bundler/*` & `Gemspec/*` — Dependency & Gem Hygiene (2)

| Rule                          | Scope                  | Description                                                        | Guide                                               |
| :---------------------------- | :--------------------- | :----------------------------------------------------------------- | :-------------------------------------------------- |
| `Bundler/DuplicatedGem`       | `Gemfile`, `*.gemspec` | Flags duplicate `gem 'name'` declarations in the same file.        | [Guide](docs/cops/bundler/duplicated_gem.md)        |
| `Gemspec/RequiredRubyVersion` | `*.gemspec`            | Flags `.gemspec` files missing `spec.required_ruby_version = ...`. | [Guide](docs/cops/gemspec/required_ruby_version.md) |

### `Metrics/*` — Code Complexity Guardrails (1)

| Rule                           | Config              | Description                                                                                                                                             | Guide                                               |
| :----------------------------- | :------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------ | :-------------------------------------------------- |
| `Metrics/CyclomaticComplexity` | `Max: 10` (default) | Flags methods whose `1 + decision points` (`if`, `elsif`, `unless`, `while`, `until`, `for`, `when`, `in`, `rescue`, `&&`, `\|\|`, `?:`) exceeds `Max`. | [Guide](docs/cops/metrics/cyclomatic_complexity.md) |

---

## Extension Settings

| Setting                         | Default | Description                                                                                                 |
| :------------------------------ | :------ | :---------------------------------------------------------------------------------------------------------- |
| `prismcop.enable`               | `true`  | Enable or disable PrismCop real-time linting (scoped per workspace folder).                                 |
| `prismcop.autocorrect`          | `true`  | Automatically apply auto-corrections when saving a Ruby file (`willSaveWaitUntil`).                         |
| `prismcop.safeAutocorrect`      | `true`  | When `true`, apply only safe auto-corrections (`rubocop -a`); when `false`, apply all fixes (`rubocop -A`). |
| `prismcop.lintMode`             | `false` | When `true`, run only `Lint/*` and `Security/*` cops.                                                       |
| `prismcop.targetRubyVersion`    | `null`  | Explicit target Ruby version (e.g., `"2.6"`, `"3.2"`, `"4.0"`). Auto-detected when `null`.                  |
| `prismcop.targetRailsVersion`   | `null`  | Explicit target Rails version (e.g., `"3.2"`, `"5.2"`, `"7.1"`, `"8.0"`). Auto-detected when `null`.        |
| `prismcop.configPath`           | `null`  | Optional explicit path to a `.prismcop.yml` or `.rubocop.yml` configuration file.                           |
| `prismcop.fixAll.includeUnsafe` | `false` | Include `(unsafe)` behavior-changing fixes when running `source.fixAll`.                                    |
| `prismcop.trace.server`         | `"off"` | Trace Language Server protocol traffic (`"off"`, `"messages"`, `"verbose"`).                                |

---

## Attribution & Compatibility

PrismCop is an independent, community project inspired by [RuboCop](https://rubocop.org/) and the community [Ruby](https://rubystyle.guide/) and [Rails](https://rails.rubystyle.guide/) Style Guides, and is not affiliated with or officially endorsed by the RuboCop team.

- Cop names and `.rubocop.yml` configuration conventions are compatible with [RuboCop](https://rubocop.org/) (MIT License).
- Ruby parsing is powered by [`@ruby/prism`](https://github.com/ruby/prism) (MIT License).

---

## License

MIT
