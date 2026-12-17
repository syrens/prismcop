# PrismCop Rules & Version Compatibility Reference

PrismCop ships **65 RuboCop-compatible cops across 11 departments** (64 AST/layout rules + real-time `Lint/Syntax`), with automatic Ruby (`2.1.5`–`4.0+`) and Rails (`3.2`–`8.x`) version gating.

---

## Ruby (`2.1.5`–`4.0+`) & Rails (`3.2`–`8.x`) Compatibility Matrix

- **`TargetRubyVersion` priority:** `prismcop.targetRubyVersion` / `--target-ruby-version` → `.prismcop.yml`/`.rubocop.yml` (`AllCops.TargetRubyVersion`) → `.ruby-version`/`.tool-versions` → `Gemfile.lock`/`Gemfile` → fallback `3.3`.
- **`TargetRailsVersion` priority:** `prismcop.targetRailsVersion` / `--target-rails-version` → `.prismcop.yml`/`.rubocop.yml` (`AllCops.TargetRailsVersion`) → `Gemfile.lock` (`rails`/`railties`/`activerecord`) → `Gemfile`.
- **Configuration & Directives:** Walks upward for `.prismcop.yml` (preferred) or `.rubocop.yml` (stopping at `.git` boundaries), supports local `inherit_from` (cycle-safe with deduplicated `Exclude` union merging), ignores unknown third-party RuboCop keys (`RSpec/*`, `FactoryBot/*`) cleanly, excludes `vendor/**`, `node_modules/**`, `tmp/**`, `log/**`, `db/schema.rb`, `bin/**`, and `.git/**` by default, and honors inline `# rubocop:disable` / `# prismcop:disable` (`enable` and `todo` variants; `Lint/Syntax` is non-suppressible).

| Target Version        | Automatically Enabled / Gated Behavior                                                                                                                                                                                                                                              |
| :-------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Ruby `2.1`–`2.2`**  | Enables `SyntaxCompat/SafeNavigation`, `SyntaxCompat/SquigglyHeredoc`, `SyntaxCompat/NumberedParameters`, `SyntaxCompat/PatternMatching`, `SyntaxCompat/EndlessMethod`, `SyntaxCompat/HashValueOmission`, `Security/YAMLLoad`. Skips `Style/FrozenStringLiteralComment` (`>= 2.3`). |
| **Ruby `2.3`–`2.6`**  | Enables `Style/FrozenStringLiteralComment` (`>= 2.3`), `SyntaxCompat/NumberedParameters`, `SyntaxCompat/PatternMatching`, `SyntaxCompat/EndlessMethod`, `SyntaxCompat/HashValueOmission`, `Security/YAMLLoad`.                                                                      |
| **Ruby `2.7`–`3.0`**  | Enables `SyntaxCompat/EndlessMethod` (`<= 2.7`), `SyntaxCompat/HashValueOmission` (`<= 3.0`), `Security/YAMLLoad` (`<= 3.0`).                                                                                                                                                       |
| **Ruby `3.1`–`4.0+`** | All modern Ruby `3.x`/`4.0+` syntax (`it`, `&` forwarding, endless methods, pattern matching) accepted with zero false compatibility warnings; Psych 4 `YAML.load` safe by default (`Security/YAMLLoad` skipped).                                                                   |
| **Rails `3.2`**       | Skips `Rails/FindBy` (`>= 4.0`), `Rails/WhereNot` (`>= 4.0`), `Rails/PermitAllParameters` (`>= 4.0`), `Rails/SaveBang` `.update!` (`>= 4.0`), `Rails/EnumHash` (`>= 4.1`), and `Rails/HttpPositionalArguments` (`>= 5.0`). |
| **Rails `4.0`–`4.2`** | Enables `Rails/PermitAllParameters` (`>= 4.0`) and `Rails/EnumHash` (`>= 4.1`); skips `Rails/HttpPositionalArguments` (`>= 5.0`).                                                                                                                                                   |
| **Rails `5.0`–`8.x`** | Enables full `Rails/*` suite including `Rails/HttpPositionalArguments` and `Rails/EnumHash` (supporting both keyword `enum status: [...]` and Rails 7+/8 positional `enum :status, [...]`).                                                                                         |

---

## Included Rules (`v0.3.5` — 65 Total Cops across 11 Departments: 64 Rules + `Lint/Syntax`)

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

| Rule                               | Target Ruby | Description                                                                                                                                    | Auto-Fix                                                         | Guide                                       |
| :--------------------------------- | :---------- | :--------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------- | :------------------------------------------ |
| `Style/FrozenStringLiteralComment` | `>= 2.3`    | Enforces `# frozen_string_literal` magic comment (`EnforcedStyle: always \| always_true \| never`).                                            | Safe (insert/remove); Unsafe (`false` → `true` in `always_true`) | —                                           |
| `Style/RedundantReturn`            | All         | Flags redundant final single-value `return` in method bodies.                                                                                  | Safe (strips `return`)                                           | —                                           |
| `Style/HashSyntax`                 | All         | Flags Ruby 1.8 hash rockets (`:foo => bar`) for valid symbol identifiers.                                                                      | Safe (`foo: bar`)                                                | [Guide](cops/style/hash_syntax.md)          |
| `Style/GuardClause`                | All         | Flags methods whose entire body is wrapped in a single `if`/`unless` block without `else`.                                                     | —                                                                | [Guide](cops/style/guard_clause.md)         |
| `Style/Documentation`              | All         | Flags undocumented top-level classes/modules (auto-skips tests, migrations, config, Rails base subclasses, and documented namespace wrappers). | —                                                                | [Guide](cops/style/documentation.md)        |
| `Style/DocumentationMethod`        | All         | Flags undocumented public methods in `app/services/**`, `app/operations/**`, and `app/queries/**` (exempts `initialize`).                      | —                                                                | [Guide](cops/style/documentation_method.md) |

### `Layout/*` — Formatting Hygiene (2)

| Rule                        | Target Ruby | Description                                                                                                                  | Auto-Fix                                            | Guide                                        |
| :-------------------------- | :---------- | :--------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------- | :------------------------------------------- |
| `Layout/TrailingWhitespace` | All         | Flags trailing spaces/tabs on lines (ignoring multiline string/heredoc interiors while still flagging heredoc opener lines). | Safe (removes trailing whitespace)                  | —                                            |
| `Layout/TrailingEmptyLines` | All         | Ensures non-empty files end with exactly one trailing newline (`\n`).                                                        | Safe (adds missing / trims extra trailing newlines) | [Guide](cops/layout/trailing_empty_lines.md) |

### `Performance/*` — Allocation & Traversal Optimizations (3)

| Rule                  | Target Ruby | Description                                                              | Auto-Fix                                                                 |
| :-------------------- | :---------- | :----------------------------------------------------------------------- | :----------------------------------------------------------------------- |
| `Performance/Detect`  | All         | Flags `select`/`find_all` chained with `.first` or `.last` (0-arg).      | Safe (`detect` for `.first`); Unsafe (`reverse_each.detect` for `.last`) |
| `Performance/Count`   | All         | Flags `select`/`reject` chained with `.count`/`.size`/`.length` (0-arg). | Safe (`count` for `select`)                                              |
| `Performance/FlatMap` | All         | Flags `map`/`collect` chained with `.flatten(1)`.                        | Safe (`flat_map`)                                                        |

### `Lint/*` — Bug, Unused Code, Syntax & Debug Traps (17)

| Rule                                | Description                                                                                                                    | Auto-Fix                                                                 | Guide                                                    |
| :---------------------------------- | :----------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------- | :------------------------------------------------------- |
| `Lint/Syntax`                       | Real-time `@ruby/prism` parse errors (always active, non-suppressible).                                                        | —                                                                        | —                                                        |
| `Lint/Debugger`                     | Flags `binding.pry`, `binding.irb`, `byebug`, `debugger`, and `save_and_open_page`.                                            | Safe (removes standalone statement)                                      | [Guide](cops/lint/debugger.md)                           |
| `Lint/AssignmentInCondition`        | Flags unparenthesized assignments in `if`/`unless`/`while`/`until` conditions.                                                 | —                                                                        | [Guide](cops/lint/assignment_in_condition.md)            |
| `Lint/DuplicateBranch`              | Flags identical non-empty `if`/`elsif`/`else` and `case`/`when`/`else` bodies (ignoring whitespace/comments).                  | —                                                                        | [Guide](cops/lint/duplicate_branch.md)                   |
| `Lint/DuplicateHashKey`             | Flags duplicate literal keys in hashes and keyword arguments.                                                                  | —                                                                        | —                                                        |
| `Lint/DuplicateMethods`             | Flags duplicate `def` definitions (separating instance vs. singleton methods) in the same class/module scope.                  | —                                                                        | [Guide](cops/lint/duplicate_methods.md)                  |
| `Lint/EmptyEnsure`                  | Flags empty `ensure` blocks.                                                                                                   | —                                                                        | —                                                        |
| `Lint/FloatComparison`              | Flags exact `==` / `!=` comparisons against floating-point literals.                                                           | —                                                                        | —                                                        |
| `Lint/PredicateReturn`              | Flags predicate methods (`def foo?`) returning non-boolean literals and pure boolean methods (`def foo`) missing a `?` suffix. | —                                                                        | [Guide](cops/lint/predicate_return.md)                   |
| `Lint/RescueException`              | Flags `rescue Exception` and `rescue ::Exception` (exempts explicit bare `raise` re-raises).                                   | Unsafe (`StandardError`)                                                 | [Guide](cops/lint/rescue_exception.md)                   |
| `Lint/ShadowingOuterLocalVariable`  | Flags block parameters shadowing outer local variables in the enclosing scope (skips `_` and `_`-prefixed parameters).         | —                                                                        | [Guide](cops/lint/shadowing_outer_local_variable.md)     |
| `Lint/SuppressedException`          | Flags empty `rescue` blocks (without an explanatory comment) and inline `expr rescue nil`.                                     | —                                                                        | [Guide](cops/lint/suppressed_exception.md)               |
| `Lint/UnreachableCode`              | Flags statements after unconditional `return`, `raise`, `break`, or `next`.                                                    | —                                                                        | [Guide](cops/lint/unreachable_code.md)                   |
| `Lint/UnusedMethodArgument`         | Flags unused method parameters (skipping empty bodies, forwarding `super`, and `_`-prefixed names).                            | Safe (prefixes `_` on positional/rest/block args); Unsafe (keyword args) | [Guide](cops/lint/unused_method_argument.md)             |
| `Lint/UnusedBlockArgument`          | Flags unused block parameters (`\|x\|`) (skipping empty bodies and `_`-prefixed names).                                        | Safe (prefixes `_`)                                                      | [Guide](cops/lint/unused_block_argument.md)              |
| `Lint/UselessAssignment`            | Flags local variable assignments never read before scope exit or reassignment.                                                 | —                                                                        | [Guide](cops/lint/useless_assignment.md)                 |
| `Lint/Void`                         | Flags pure literals, variable reads, and non-mutating binary expressions used in void context.                                 | —                                                                        | [Guide](cops/lint/void.md)                               |

### `Rails/*` — ActiveRecord, Security, Performance & Correctness (20)

| Rule                              | Target Rails | Description                                                                                                              | Auto-Fix                                                                                             | Guide                                                |
| :-------------------------------- | :----------- | :----------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------- | :--------------------------------------------------- |
| `Rails/Output`                    | All          | Flags `puts`, `p`, `pp`, and `print` calls with arguments inside `app/`.                                                 | Unsafe (`Rails.logger.info`)                                                                         | —                                                    |
| `Rails/OutputSafety`              | All          | Flags `.html_safe` and `raw(...)` XSS sinks.                                                                             | —                                                                                                    | [Guide](cops/rails/output_safety.md)                 |
| `Rails/PermitAllParameters`       | `>= 4.0`     | Flags `.permit!` mass-assignment bypasses.                                                                               | —                                                                                                    | [Guide](cops/rails/permit_all_parameters.md)         |
| `Rails/DuplicateAssociation`      | All          | Flags duplicate `has_many`/`has_one`/`belongs_to`/`has_and_belongs_to_many` declarations in Rails models.                | —                                                                                                    | [Guide](cops/rails/duplicate_association.md)         |
| `Rails/FindBy`                    | `>= 4.0`     | Flags `.where(...).first` and `.where(...).take` (skipping `.order(...)` chains) in favor of `.find_by(...)`.            | Safe (`.find_by(...)`)                                                                               | [Guide](cops/rails/find_by.md)                       |
| `Rails/FindEach`                  | All          | Flags `.all.each { ... }` and `.where(...).each { ... }` on ActiveRecord scopes.                                         | Safe (`.all.each` → `.find_each`); Unsafe (`.where(...).each`)                                       | [Guide](cops/rails/find_each.md)                     |
| `Rails/NegateInclude`             | `>= 3.1`     | Flags `!collection.include?(item)` on Rails projects in favor of `collection.exclude?(item)`.                            | Safe (`.exclude?(...)`)                                                                              | [Guide](cops/rails/negate_include.md)                |
| `Rails/Pluck`                     | `>= 3.2`     | Flags `.map(&:attr)`, `.map { \|x\| x.attr }`, and `.map { \|x\| x[:col] }` on ActiveRecord scopes.                      | Unsafe (`.pluck(:attr)`)                                                                             | [Guide](cops/rails/pluck.md)                         |
| `Rails/WhereExists`               | All          | Flags `.where(...).exists?`, `.where(...).any?`, and `.where(...).present?`.                                             | Safe (Hash/Array `.where(...).exists?` → `.exists?(...)`); Unsafe (multi-arg SQL → `exists?([...])`) | [Guide](cops/rails/where_exists.md)                  |
| `Rails/WhereNot`                  | `>= 4.0`     | Flags raw SQL negation in `.where(...)` (`IS NOT NULL`, `!= ?`, `<> ?`) in favor of `.where.not(...)`.                   | Safe (`IS NOT NULL` → `.where.not(col: nil)`); Unsafe (`!= ?`/`<> ?` → `.where.not(col: val)`)       | [Guide](cops/rails/where_not.md)                     |
| `Rails/HttpPositionalArguments`   | `>= 5.0`     | Flags Rails 4-style positional hash args in HTTP test helpers (`get`, `post`, etc.) in `spec/**/*` and `test/**/*`.      | Safe (`params: { ... }`, `headers: { ... }`)                                                         | [Guide](cops/rails/http_positional_arguments.md)     |
| `Rails/HttpStatus`                | All          | Flags numeric HTTP status codes in `render` / `head` inside `app/controllers/`.                                          | Unsafe (symbolic Rack status)                                                                        | —                                                    |
| `Rails/SaveBang`                  | All          | Flags unchecked `.save`, `.create`, and `.update` calls in services, jobs, workers, and operations.                      | Unsafe (`.save!`, `.create!`, `.update!`)                                                            | [Guide](cops/rails/save_bang.md)                     |
| `Rails/SkipsModelValidations`     | All          | Flags `update_all`, `update_column`, `update_columns`, `delete_all`, `toggle!`, `touch`, `increment!`, and `decrement!`. | —                                                                                                    | [Guide](cops/rails/skips_model_validations.md)       |
| `Rails/TimeZone`                  | All          | Flags `Time.now` (0-arg), `Date.today`, and `Time.parse(...)` (without block) outside plain-Ruby root files.             | Safe (`Time.current`, `Date.current`, `Time.zone.parse`)                                             | [Guide](cops/rails/time_zone.md)                     |
| `Rails/EnvironmentVariableAccess` | All          | Flags direct `ENV[...]` and `ENV.fetch(...)` reads in `app/{models,controllers,services,jobs}/**`.                       | —                                                                                                    | [Guide](cops/rails/environment_variable_access.md)   |
| `Rails/HasManyOrHasOneDependent`  | All          | Flags `has_many` / `has_one` associations missing `dependent:` in `app/models/**` (exempts `through:`).                  | —                                                                                                    | [Guide](cops/rails/has_many_or_has_one_dependent.md) |
| `Rails/Blank`                     | All          | Flags `!x.present?` in favor of `x.blank?`.                                                                              | Safe (`x.blank?`)                                                                                    | [Guide](cops/rails/blank.md)                         |
| `Rails/Present`                   | All          | Flags `!x.blank?` in favor of `x.present?`.                                                                              | Safe (`x.present?`)                                                                                  | [Guide](cops/rails/present.md)                       |
| `Rails/EnumHash`                  | `>= 4.1`     | Flags array-backed ActiveRecord `enum` definitions in `app/models/**` in favor of explicit hash mappings.                | —                                                                                                    | [Guide](cops/rails/enum_hash.md)                     |

### `Security/*` — High-Risk Calls (4)

| Rule                   | Target Ruby | Description                                                                                                  | Auto-Fix                  | Guide                          |
| :--------------------- | :---------- | :----------------------------------------------------------------------------------------------------------- | :------------------------ | :----------------------------- |
| `Security/Eval`        | All         | Flags string/dynamic `eval`, `binding.eval`, `instance_eval`, and `class_eval` calls (allowing block forms). | —                         | [Guide](cops/security/eval.md) |
| `Security/Open`        | All         | Flags `open` and `URI.open` with dynamic or leading-pipe inputs (command/SSRF risk).                         | —                         | [Guide](cops/security/open.md) |
| `Security/YAMLLoad`    | `<= 3.0`    | Flags unsafe `YAML.load` prior to Psych 4.                                                                   | Unsafe (`YAML.safe_load`) | —                              |
| `Security/MarshalLoad` | All         | Flags `Marshal.load` and `Marshal.restore`.                                                                  | —                         | —                              |

### `Naming/*` — Ruby Naming Conventions (4)

| Rule                             | Description                                                                                                  | Auto-Fix | Guide                                               |
| :------------------------------- | :----------------------------------------------------------------------------------------------------------- | :------- | :-------------------------------------------------- |
| `Naming/MethodName`              | Flags `def` method names not in `snake_case` (allowing operator methods).                                    | —        | [Guide](cops/naming/method_name.md)                 |
| `Naming/ClassAndModuleCamelCase` | Flags `class`/`module` names containing underscores (`_`).                                                   | —        | [Guide](cops/naming/class_and_module_camel_case.md) |
| `Naming/ConstantName`            | Flags constant assignments not in `SCREAMING_SNAKE_CASE` (allowing `CamelCase` class/module/struct aliases). | —        | [Guide](cops/naming/constant_name.md)               |
| `Naming/PredicatePrefix`         | Flags predicate methods prefixed with `is_`, `has_`, or `have_` ending in `?`.                               | —        | [Guide](cops/naming/predicate_prefix.md)            |

### `Bundler/*` & `Gemspec/*` — Dependency & Gem Hygiene (2)

| Rule                          | Scope                  | Description                                                        | Guide                                          |
| :---------------------------- | :--------------------- | :----------------------------------------------------------------- | :--------------------------------------------- |
| `Bundler/DuplicatedGem`       | `Gemfile`, `*.gemspec` | Flags duplicate `gem 'name'` declarations in the same file.        | [Guide](cops/bundler/duplicated_gem.md)        |
| `Gemspec/RequiredRubyVersion` | `*.gemspec`            | Flags `.gemspec` files missing `spec.required_ruby_version = ...`. | [Guide](cops/gemspec/required_ruby_version.md) |

### `Metrics/*` — Code Complexity Guardrails (1)

| Rule                           | Config              | Description                                                                                                                                             | Guide                                          |
| :----------------------------- | :------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------- |
| `Metrics/CyclomaticComplexity` | `Max: 10` (default) | Flags methods whose `1 + decision points` (`if`, `elsif`, `unless`, `while`, `until`, `for`, `when`, `in`, `rescue`, `&&`, `\|\|`, `?:`) exceeds `Max`. | [Guide](cops/metrics/cyclomatic_complexity.md) |
