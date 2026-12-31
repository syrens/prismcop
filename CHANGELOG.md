# Changelog

All notable changes to **PrismCop** will be documented in this file.

## [0.3.9] - 2026-12-31

### Added

- **Ruby 4.1 Parser Grammar Mapping (`server/src/parser.ts`):** Updated `prismVersionForTarget` to pass `"4.1"` for target Ruby `>= 4.1` (leaving `"@ruby/prism": "~2.1.0"` untouched), enabling zero-error parsing of Ruby 4.0 leading logical operators (`&&`, `||`, `and`, `or`) on `>= 4.0` and Ruby 4.1 trailing parameter commas (`def foo(a:, b:,); end`, `def foo(a, b,); end`) on `>= 4.1`.
- **3 New Ruby 4.0 / 4.1 Upgrade Cops (86 Total Cops across 11 Departments: 85 Rules + `Lint/Syntax`; `INDEX_CACHE_SCHEMA_VERSION = 3` unchanged):**
  - **`Lint/ObjectSpaceId2Ref`:** Flags `ObjectSpace._id2ref` / `::ObjectSpace._id2ref` (deprecated in Ruby 4.0, removed in Ruby 4.1) + guide (`docs/cops/lint/object_space_id2_ref.md`).
  - **`Lint/ToSetArguments`:** Flags `.to_set(...)` / `&.to_set(...)` calls with non-block arguments (deprecated in Ruby 4.0, removed in Ruby 4.1; allows no-arg, block-only, and `&:id` calls) + guide (`docs/cops/lint/to_set_arguments.md`).
  - **`Lint/Ruby2Keywords` (`>= 3.0`):** Flags receiverless or `self.` `ruby2_keywords` calls with `>= 1` argument (deprecated in Ruby 4.1, planned removal in Ruby 4.4) + guide (`docs/cops/lint/ruby2_keywords.md`).

### Changed

- **Unified Non-Ruby Template Guard (`server/src/config.ts`, `engine.ts`, `workspaceManager.ts`, `cli/src/index.ts`, `client/src/extension.ts`, `frozenStringLiteralComment.ts`):** Generalized `isErbTemplateFile` to `isNonRubyTemplateFile` covering `/\.(?:erb|rhtml|rxml|haml|slim|liquid)$/i` (keeping pure-Ruby `.jbuilder`/`.builder` active), hid the Status Bar / guarded `fixAll` on excluded template tabs mapped to `languageId: "ruby"` (`L2`), and short-circuited `getDefinition`, `getHover`, `getReferences`, `prepareRename`, `rename`, and `getDocumentSymbols` on template files while preserving controller-to-view `F12` jumps (`L3`).
- **`Security/Open` copy refinement:** Clarified the diagnostic message for leading-pipe strings (static and interpolated `"|..."`) to note Ruby 4.0 removed pipe-command execution via `Kernel#open`.

## [0.3.8] - 2026-12-28

### Added

- **10 New Mentorship, Compatibility & Security Cops (83 Total Cops across 11 Departments: 82 Rules + `Lint/Syntax`; `INDEX_CACHE_SCHEMA_VERSION = 3` unchanged):**
  - **`SyntaxCompat/AnonymousBlockForwarding` (`<= 3.0`):** Flags Ruby 3.1+ anonymous block forwarding (`def m(&)` / `foo(&)`).
  - **`SyntaxCompat/AnonymousRestForwarding` (`<= 3.1`):** Flags Ruby 3.2+ anonymous `*` / `**` forwarding inside call argument lists (including `foo(a: 1, **)`), skipping bare `def m(*)` / `def m(**)` declarations and multi-assignments.
  - **`SyntaxCompat/ItBlockParameter` (`<= 3.3`):** Flags Ruby 3.4+ implicit `it` block/lambda parameters (handling Prism's `version: "3.3"` `CallNode("it")` parse path), guarded against local vars, params, `def it`, `||` pipes, and RSpec `it` / `let(:it)` helpers.
  - **`Security/JSONLoad`:** Flags `JSON.load` / `::JSON.load` with `safe: false` 1-arg autofix to `JSON.parse` (diagnostic-only for 2+ args or `create_additions`) + guide (`docs/cops/security/json_load.md`).
  - **`Security/IoMethods`:** Flags non-array `IO.popen` calls (skipping array-form `IO.popen(["cmd", arg])`) and dynamic/pipe-prefixed `IO.{read,binread,readlines,foreach,write,binwrite}` calls (skipping static non-pipe literals, `File.*`, and `IO.sysopen`) + guide (`docs/cops/security/io_methods.md`).
  - **`Rails/SqlInjection` _(PrismCop-native)_:** Flags unsafe string interpolation in ActiveRecord query methods and `Arel.sql` (allowing `quote`, `quote_column_name`, `sanitize_sql*`, `table_name`, and `quoted_table_name`) + guide (`docs/cops/rails/sql_injection.md`).
  - **`Lint/SafeNavigationChain`:** Flags unsafe `.method`, binary op, and `[]` calls chained directly after `&.` (with standard `NilClass` / ActiveSupport allowlist) + guide (`docs/cops/lint/safe_navigation_chain.md`).
  - **`Lint/ReturnInVoidContext`:** Flags value-returning `return <expr>` inside `initialize` and setter (`def foo=`) methods (excluding `[]=`, comparisons, `def self.initialize`, lambdas, and nested `def`s) + guide (`docs/cops/lint/return_in_void_context.md`).
  - **`Lint/AmbiguousAssignment`:** Flags `=-`, `=+`, `=*`, `=!` with whitespace before `=` and zero whitespace after `=` across variable/constant/setter writes (including `a.b =-1` and `a[:k] =- 1`, skipping default parameters, spaced assignments, compact `x=-1`, and stabby lambdas `x =-> { 1 }`) + guide (`docs/cops/lint/ambiguous_assignment.md`).
  - **`Lint/RedundantCopDisableDirective`:** Tracks per-directive-instance `usedTokens` in `server/src/directives.ts` / `engine.ts` for `# rubocop:` and `# prismcop:` block/inline disables, department disables, and `all` — diagnostic-only, ignoring unknown third-party cops and inactive version-gated/disabled PrismCop cops, never self-satisfying or looping + guide (`docs/cops/lint/redundant_cop_disable_directive.md`).

### Fixed

- **Ignore `.erb` templates during linting, formatting, and autofix:** Skip `/\.erb$/i` files (`.html.erb`, `.text.erb`, `.js.erb`, `.json.erb`, `.turbo_stream.erb`, etc.) across `LintEngine`, LSP validation/formatting/save-time autofix/`codeAction` (even when mapped to `languageId: "ruby"`), and direct CLI / `--stdin` runs, while preserving controller-to-view `F12` navigation. Added defense-in-depth template extension skipping (`erb`, `rhtml`, `rxml`, `haml`, `slim`, `liquid`) in `Style/FrozenStringLiteralComment`.

## [0.3.7] - 2026-12-25

### Added

- **Model Schema Hover Card (`server/src/navigation/{types,extractor,resolver,providers,diskCache}.ts`, `workspaceManager.ts`):**
  - Hovering a single concrete ActiveRecord model class (`class User < ApplicationRecord` or a `User` constant usage) now appends its `db/schema.rb` table name, clickable schema link, up to 10 columns with types/nullability/defaults, and `*+N more columns — open db/schema.rb*` truncation when `> 10` columns.
  - Supports explicit `self.table_name = "..."` / `table_name = "..."`, skips `self.abstract_class = true`, resolves namespaced candidates (`billing_invoices` → `invoices`), and includes lazy single-file fallback for warm `v0.3.5`/`v0.3.6` snapshots.
- **`delegate` Target Jump-Through (`server/src/navigation/{types,extractor,resolver,providers,diskCache}.ts`, `rename.ts`, `workspaceManager.ts`):**
  - Extracts optional validated `delegateTo?: { receiver, targetMethod }` metadata (supporting multi-symbol lists, `prefix: true` / `prefix: :owner`, `allow_nil: true`, `private: true`, `to: :class` → singleton methods, and `to: :@ivar` stripped to `ivar`).
  - `F12` / `Cmd + Click` and Hover follow `delegate` targets statically (cycle-guarded, max depth `4`) through `belongs_to` / `has_one` associations (respecting `class_name:`) to target methods or `db/schema.rb` columns, falling back cleanly to the macro line when unresolved, showing `*Delegated from* ...` breadcrumbs on Hover, and keeping `F2` Safe Rename disabled for delegated methods. Includes lazy single-line parsing for warm `v0.3.5`/`v0.3.6` snapshots.
- **Status Bar Effective Config Inspector (`server/src/config.ts`, `types.ts`, `workspaceManager.ts`, `server.ts`, `client/src/extension.ts`, `package.json`):**
  - Tracks human-readable detection sources for `TargetRubyVersion` and `TargetRailsVersion` (formatted strictly from `{ major, minor }` integer parts), active `configFile`, and loaded `inherit_from` chain (`loadedConfigFiles`).
  - Registers **`PrismCop: Show Effective Config`** (`prismcop.showEffectiveConfig`), adds `$(info) Show Effective Config` to the Status Bar Quick-Pick menu (with multi-root `showWorkspaceFolderPick` fallback), and logs the formatted report + navigation cache stats via `prismcop/effectiveConfig` to the **PrismCop** Output channel.
- **CI & Coding-Agent CLI Formatters (`cli/src/formatters/sarif.ts`, `compact.ts`, `cli/src/index.ts`, `docs/CLI.md`):**
  - Added `--format sarif` emitting deterministic **SARIF 2.1.0** JSON (`rules` A–Z, `helpUri`, 1-based regions, POSIX relative URI-encoded paths, `0` stderr bytes) ready for GitHub Code Scanning.
  - Added `--format compact` emitting zero-ANSI single-line `<path>:<line>:<col>: <severity>: [<ruleId>] <message>` output (sanitizing embedded newlines, `0` stdout bytes when clean) for coding-agent loops and problem matchers.
- **4 New High-Signal Version-Gated Cops (73 Total Cops across 11 Departments: 72 Rules + `Lint/Syntax`):**
  - **`Rails/PluckInWhere` (`>= 3.2`):** Flags `.pluck(:col)` inside `.where(...)` / `.where.not(...)` / `IN (?)`, with `safe: true` auto-fix to `.select(:col)` only on constant-rooted receiver chains without `&.` or overlapping comments (`safe: false` on local var/method receivers) + guide (`docs/cops/rails/pluck_in_where.md`).
  - **`Rails/ReversibleMigration` (`db/migrate/**/\*.rb`/`ActiveRecord::Migration`):** Flags irreversible `execute`, `change_column`, non-`from:/to:` `change_column_default`, typeless `remove_column`, single-arg `remove_foreign_key`, and blockless `drop_table`inside`def change` + guide (`docs/cops/rails/reversible_migration.md`).
  - **`Performance/MapCompact` (`>= 2.7`):** Flags `.map`/`.collect` with block or `&:sym` chained with `.compact` with `safe: false` auto-fix to `filter_map` + guide (`docs/cops/performance/map_compact.md`).
  - **`Rails/StrongParametersExpect` (`>= 8.0`):** Flags `params.require(:key).permit(...)` (diagnostic-only) in favor of Rails 8+ `params.expect(key: [...])` + guide (`docs/cops/rails/strong_parameters_expect.md`).
- **2 New AST Refactoring Actions (`CodeActionKind.RefactorRewrite`):**
  - **Toggle Guard Clause / Modifier Conditional (`server/src/refactor/toggleGuardClause.ts`):** Converts standalone single-statement `if`/`unless` blocks ↔ modifier form with comment, heredoc, local-var cross-reference, bare `and`/`or`, CRLF/LF, and 120-code-point guards.
  - **Flip `if` ↔ `unless` (`server/src/refactor/flipIfUnless.ts`):** Cleanly unwraps `!expr`, flips `==` ↔ `!=`, wraps binary/logical expressions as `!(...)`, and rejects `elsif`/`else`, assignments, `and`/`or`/`not`, and multiline conditions with comments.
- **Warm Disk Cache Compatibility (`server/src/navigation/diskCache.ts`):**
  - Preserved `INDEX_CACHE_SCHEMA_VERSION = 3` so existing `v0.3.5` and `v0.3.6` persistent navigation snapshots load cleanly without forced cold re-indexing.

## [0.3.6] - 2026-12-20

### Added

- **Cached Zero-Ruby `TargetRubyVersion` Detection & Cop Gating (`server/src/types.ts`, `config.ts`, `engine.ts`, `rules/`):**
  - Added `{ major, minor }` `RubyVersion` helpers (`parseRubyVersionParts`, `compareRubyVersions`, `isRubyVersionAtLeast`, `resolveTargetRubyVersionParts`) with `(mtimeMs, size)` file caching across `.ruby-version`, `.tool-versions`, `Gemfile.lock` (`RUBY VERSION` section), and pinned `Gemfile` `ruby` directives (ignoring comments, `file:` indirection, and open-ended ranges) plus `AllCops.TargetRubyVersion` / top-level `TargetRubyVersion`.
  - Audited and gated existing cops with integer `{ major, minor }` bounds (`Style/HashSyntax >= 1.9`, `Style/FrozenStringLiteralComment >= 2.3`, `Performance/FlatMap >= 1.9`, `Security/YAMLLoad <= 3.0` with quick-fix gated at `>= 2.1`, and all `SyntaxCompat/*` rules), keeping modern mentorship cops active when Ruby version is unknown (`null`).
- **Shared `.prismcop_todo.yml` Baseline Generator & Hardened `inherit_from` (`server/src/todoGenerator.ts`, `config.ts`, `cli/src/index.ts`, `server.ts`, `client/src/extension.ts`, `package.json`):**
  - Extracted a single shared baseline generator consumed by both CLI (`prismcop --auto-gen-config [path]`) and the LSP server (`prismcop/generateTodo`), producing deterministic alphabetical `.prismcop_todo.yml` files with per-cop `# Offense count: N` comments, never silencing `Lint/Syntax`, and safely wiring `.prismcop.yml` (returning manual instructions without corrupting non-trivial YAML).
  - Registered **`PrismCop: Generate .prismcop_todo.yml Baseline`** (`prismcop.generateTodo`) and added **`$(checklist) Generate .prismcop_todo.yml Baseline`** to the Status Bar Quick-Pick menu with progress reporting and immediate diagnostic reload.
  - Hardened `inherit_from` loading in `server/src/config.ts` with canonical path containment (`canonicalizePath` + `isPathInside`) blocking `../` and symlink escapes outside the workspace/project root plus a max inheritance depth cap of `5`.
- **4 New High-Signal Mentorship Cops (69 Total Cops across 11 Departments):**
  - **`Lint/DisableCommentWithoutReason`:** Flags `# prismcop:disable`, `# rubocop:disable`, `# prismcop:todo`, and `# rubocop:todo` comments omitting a `-- <reason>` explanation + guide (`docs/cops/lint/disable_comment_without_reason.md`).
  - **`Rails/FindByOrAssignmentMemoization` (`>= 4.0`):** Flags `@ivar ||= ...find_by(...)` memoization (which re-queries on `nil` results) + guide (`docs/cops/rails/find_by_or_assignment_memoization.md`).
  - **`Rails/RedirectBackOrTo` (`>= 7.0`):** Flags `redirect_back(fallback_location: ...)` with a safe auto-fix to `redirect_back_or_to(...)` (guarded against comments, `**kwargs`, unexpected positional args, and bare hash fallbacks) + guide (`docs/cops/rails/redirect_back_or_to.md`).
  - **`Rails/MultipleRoutePaths` (`config/routes.rb` & `config/routes/**/\*.rb`):** Flags single route calls passing multiple path arguments or multi-element path arrays + guide (`docs/cops/rails/multiple_route_paths.md`).
- **AST Refactoring Code Action: Toggle `{ ... } ↔ do ... end` (`server/src/refactor/toggleBlockStyle.ts`, `workspaceManager.ts`, `server.ts`):**
  - Added `CodeActionKind.RefactorRewrite` support triggered on block openers, closers, or owning call header lines, with strict Ruby precedence guards (`foo bar { |x| x }`, `a + b.map { |x| x }`, `foo bar do ... end`), comment/heredoc/`begin`/`rescue`/`ensure` checks, and a 120-character single-line limit.
- **Warm Disk Cache Upgrade Compatibility (`server/src/navigation/diskCache.ts`):**
  - Preserved `INDEX_CACHE_SCHEMA_VERSION = 3` so existing `v0.3.5` persistent navigation caches remain valid across the `0.3.5 → 0.3.6` upgrade without forcing a cold re-index.

## [0.3.5] - 2026-12-18

### Added

- **Rails `config/routes.rb` Route Helper Navigation (`server/src/navigation/routesParser.ts`, `diskCache.ts`, `symbolIndex.ts`, `resolver.ts`, `providers.ts`, `references.ts`, `rename.ts`, `workspaceManager.ts`):**
  - Parses `<projectRoot>/config/routes.rb` and static `draw(:name)` / `draw("admin/billing")` files strictly inside `<projectRoot>/config/routes/**/*.rb` (canonical path boundary check, cycle guard, max depth `5`) using `@ruby/prism` WASM—supporting `resources`/`resource` (`only:`, `except:`, `as:`, `path:`, `controller:`, `module:`, `param:`, nested resources, `member`/`collection`), HTTP verb routes (`get`, `post`, `put`, `patch`, `delete`, `match`, `root`, hash-rocket `=>`, `"ctrl#action"` shorthand, `to:`, `controller:`+`action:`, `as:`, `on:`), `namespace`, `scope`, and `constraints`.
  - **Go to Definition (`F12` / `Cmd + Click`):** Jumps from `*_path` / `*_url` helpers directly to the route DSL line in `config/routes.rb` (or drawn route file), giving precedence to explicit local Ruby methods with the same name.
  - **Hover:** Displays the route helper signature, HTTP verb(s) and URL pattern, clickable controller action link (`[\`Admin::OrdersController#edit\`](...)`when indexed), route file link, and`_PrismCop_` footer.
  - **Find All References (`Shift + F12`) & Safe Rename Guard (`F2`):** Searches `refsByName` for both `<helperBase>_path` and `<helperBase>_url` (plus route declaration when `includeDeclaration` is enabled), and safely rejects `F2` rename on generated route helpers.
  - **Disk Cache `schemaVersion: 3` & Live Refresh:** Persists compact `routes` and `routeFiles` with strict validation and `stat`-only warm-boot reconciliation; refreshes live when `config/routes.rb` or `config/routes/**/*.rb` is saved, modified, or deleted (even if open or excluded from linting).
- **`ActiveSupport::Concern` Indexing & Transitive MRO Resolution (`extractor.ts`, `resolver.ts`, `references.ts`, `diskCache.ts`):**
  - Detects `extend ActiveSupport::Concern` / `extend ::ActiveSupport::Concern` and extracts `class_methods do ... end` and classic `module ClassMethods ... end` as singleton methods mixed into including classes.
  - Extracts `included do ... end` DSL declarations (`scope`, `has_many`, `belongs_to`, `has_one`, `attr_*`, `delegate`, `before_action`, `validate`) and nested `include OtherConcern` chains with cycle-guarded transitive MRO resolution and `isClassRelated` Find All References support.
- **Interactive Status Bar Quick-Pick Menu (`client/src/extension.ts`, `package.json`):**
  - Clicking `PrismCop: ✓` / `PrismCop: ⚠ N` in the Status Bar runs **`PrismCop: Menu`** (`prismcop.showMenu`) with one-click actions for Safe Auto-Fix, Toggle Lint Mode (live `ON`/`OFF`), Toggle Code Navigation (live `ON`/`OFF`), Rebuild Symbol Index, Restart Language Server, Open Settings, and Show Output Log.
- **3 New High-Signal Mentorship Cops (65 Total Cops across 11 Departments):**
  - **`Rails/WhereNot`:** Flags simple SQL negation in `.where(...)` (`IS NOT NULL` with safe auto-fix to `.where.not(col: nil)`; `!= ?`/`<> ?` with unsafe auto-fix to `.where.not(col: val)`) + guide (`docs/cops/rails/where_not.md`).
  - **`Rails/DuplicateAssociation`:** Flags duplicate `has_many`/`has_one`/`belongs_to`/`has_and_belongs_to_many` declarations in Rails models (isolating nested classes) + guide (`docs/cops/rails/duplicate_association.md`).
  - **`Lint/DuplicateBranch`:** Flags identical non-empty `if`/`elsif`/`else` and `case`/`when`/`else` bodies (ignoring whitespace/comment differences, skipping regex backreferences) + guide (`docs/cops/lint/duplicate_branch.md`).

### Fixed

- **Rails Version Gating & Cached Lockfile/Gemfile Detection (`config.ts`, `engine.ts`, `server/src/rules/rails/`):**
  - Added `(mtimeMs, size)`-cached `{ major, minor }` Rails version detection (`resolveTargetRailsVersionParts`) parsing `AllCops.TargetRailsVersion`, exact 4-space `GEM` → `specs:` entries in `Gemfile.lock` (`rails` → `activerecord` → `railties`), and pinned `Gemfile` constraints (ignoring comments and open-ended ranges).
  - Gated `Rails/FindBy` (`>= 4.0` + Rails context), `Rails/WhereNot` (`>= 4.0`), `Rails/NegateInclude` (`>= 3.1`), `Rails/Pluck` (`>= 3.2`), and `Rails/SaveBang` `.update!` (`>= 4.0`) so legacy Rails `3.x` apps (e.g., Rails `3.2`) never receive suggestions for APIs that raise `NoMethodError`.
- **Hover Formatting & UTF-16 Truncation Polish (`providers.ts`, `extractor.ts`):**
  - Updated YARD `@param`/`@option` formatting to wrap `*args`, `**opts`, `&block`, and `keyword:` parameter names cleanly inside backticks without stray CommonMark italic emphasis.
  - Guarded single-line 320-char hover source preview truncation against slicing between UTF-16 high/low surrogate pairs (e.g., emojis).

## [0.3.4] - 2026-12-13

### Improved

- **Symbol Hover UI Redesign (`server/src/navigation/providers.ts`, `extractor.ts`, `workspaceManager.ts`):**
  - Added a universal `PrismCop` attribution footer with keyboard hints (`F12` Definition · `Shift+F12` References · _PrismCop_) to every navigation hover popover (single symbol, multi-definition disambiguation, `db/schema.rb` columns, and Rails view/partial targets).
  - Added **lazy source body previews** for undocumented single-definition `method`, `singleton_method`, `scope`, and `attr_*` targets (dedented, capped at 6 lines / 320 chars with `# ...` truncation and automatic fence widening), read on demand from live open buffers or disk with zero extra RAM or disk cache overhead.
  - Added clean **YARD/RDoc tag formatting** (`@param`, `@option`, `@return`, `@raise`, `@author`, `@example`, `@note`, `@deprecated`, `@see`) separated from headers and footers with `---` horizontal rules, plus explicit `(\`private\`)`/`(\`protected\`)` visibility badges.
  - Upgraded **multi-definition hover** (`> 1` matches) with a clear disambiguation header (`#name (N definitions — receiver type unknown)`), deterministic priority ranking (current file → `app/models/` → `app/presenters/` → `app/services/` → `app/controllers/` → `lib/`), and clickable qualified symbol links (`[\`Class#method\`](file:///...#Lline) — relative/path.rb:line`).
- **Actionable Diagnostic Hover Messages (`server/src/rules/`):**
  - Upgraded terse `"detected."` and vague cop messages (`Style/RedundantReturn`, `Style/FrozenStringLiteralComment`, `Lint/Debugger`, `Lint/EmptyEnsure`, `Lint/FloatComparison`, `Lint/DuplicateHashKey`, `Lint/DuplicateMethods`, `Lint/UnreachableCode`, `Lint/UselessAssignment`, `Lint/Void`, `Layout/TrailingWhitespace`, `Layout/TrailingEmptyLines`, `Performance/Detect`, `Performance/Count`, `Performance/FlatMap`) to clear, actionable **`Problem — Fix`** guidance while preserving clickable `docs/cops/...` mentorship guides.

## [0.3.3] - 2026-12-09

### Added

- **Find All References (`textDocument/references` / `Shift + F12`):**
  - Added compact per-file `IndexedReference` extraction (`call`, `constant`, `callback`, `block_pass`) with an O(1) `refsByName` index on `ProjectSymbolIndex` and disk cache `schemaVersion: 2`.
  - Exact single-file lexical scope resolution for local variables & method/block parameters (respecting inner block shadowing), class/module-scoped resolution for instance variables (`@foo`), and project-scoped resolution for methods, constants, scopes, attrs, and associations with receiver/namespace false-positive filtering, `includeDeclaration` support, and a deterministic 200-result cap.
- **Safe Rename Symbol (`textDocument/prepareRename` + `textDocument/rename` / `F2`):**
  - High-confidence `prepareRename` guardrails permitting local variables/parameters, instance variables (`@foo`), private/protected methods, and unambiguous project-local classes/modules/constants while cleanly rejecting keywords, operators, `initialize`, `self`, `super`, ambiguous dynamic public callers, schema columns, and view files.
  - Validates `newName` against Ruby identifier syntax per kind and emits non-overlapping, reverse-sorted `WorkspaceEdit`s scoped strictly inside `projectRoot`.
- **Rails `db/schema.rb` Column Awareness (`server/src/navigation/schemaParser.ts`):**
  - Parses `<projectRoot>/db/schema.rb` with `@ruby/prism` (persisted in `schemaVersion: 2` disk snapshots with `stat`-only warm-boot reconciliation while keeping `db/schema.rb` excluded from linting diagnostics), extracting `create_table` blocks, typed columns (`null`/`default`), and `t.timestamps` (`created_at`/`updated_at`).
  - Supports `self.table_name = "..."` overrides and model-to-table pluralization so `user.email`, `@user.email`, and `self.email` jump directly to `db/schema.rb` and display column type/constraints in Hover.
- **Rails Controller → View & Partial Navigation (`server/src/navigation/railsViews.ts`):**
  - Resolves controller action `def <action>` in `app/controllers/**/*_controller.rb` and literal `render` / `render partial:` calls directly to existing templates under `app/views/**` (`.html.erb`, `.turbo_stream.erb`, `.json.jbuilder`, `.text.erb`, `.erb`, `.html.haml`, `.html.slim`) for both Go-to-Definition and Hover links.
- **3 New High-Signal Mentorship Cops (62 Total Cops across 11 Departments):**
  - **`Rails/FindBy`:** Flags `.where(...).first`/`.take` (exempting `.order(...)`/`.reorder(...)` chains) with safe auto-fix to `.find_by(...)` + guide (`docs/cops/rails/find_by.md`).
  - **`Rails/NegateInclude`:** Flags `!collection.include?(item)` on Rails projects with safe auto-fix to `collection.exclude?(item)` + guide (`docs/cops/rails/negate_include.md`).
  - **`Lint/ShadowingOuterLocalVariable`:** Flags block parameters shadowing outer local variables (exempting `_` and `_`-prefixed parameters) + guide (`docs/cops/lint/shadowing_outer_local_variable.md`).

## [0.3.2] - 2026-12-08

### Added

- **Zero-Dependency Ruby & Rails Code Navigation MVP (`@ruby/prism` WASM):**
  - **Featherweight Persistent Symbol Indexer & Low-Spec Scheduler (`server/src/navigation/`):** Strictly isolated per canonicalized `projectRoot`, persisting compact atomic JSON snapshots in editor `globalStorageUri` (zero repo pollution, unsaved edits kept strictly in RAM) for `<150ms` warm boots with `stat`-only `(mtimeMs, size)` incremental reconciliation, `8ms` work / `16ms` sleep CPU slicing, `app/` & `lib/` priority ordering, `1000ms` active-editing pause, `300ms` `**/*.rb` watcher burst coalescing, and a 3-project LRU / 15-minute idle RAM cap.
  - **AST Symbol Extraction:** Extracts classes, nested/compact modules, superclasses, `include`/`extend`/`prepend` mixins (including `class << self` singleton mixins), instance & singleton methods, visibility modifiers (including `private_class_method` / `public_class_method`), constants, `attr_*`, `scope`, `delegate` (with `prefix:`), and Rails associations (`class_name:` and singularized UpperCamelCase conventions).
  - **Go to Definition (`textDocument/definition`):** `Cmd + Click` / `Ctrl + Click` and `F12` jump across constants, lexical namespaces (including root `::`), Rails callbacks (`before_action`, `after_save`, etc.), Rails associations (`belongs_to` / `has_many`), `&:method_name` block-passes, explicit constant/`self`/receiverless calls, local & ivar assignment inference (`user = User.find(1)`), `super`, and ranked project-scoped fallback (capped at 20).
  - **Hover Popover with Lazy Doc Comments & Clickable File Links (`textDocument/hover`):** Displays fenced Ruby signature, kind/container, lazily loaded leading `#` doc comments (keeping RAM and disk caches lean), and Markdown-escaped clickable `[relative/path.rb:line](file:///...#Lline)` links (with cross-platform macOS, Linux, and Windows `file:///C:/...` URI safety).
  - **Workspace Symbol Search (`workspace/symbol`):** `Cmd + T` / `Ctrl + T` searches classes, modules, methods, constants, attributes, associations, and scopes across active projects (capped at 100).
- **Dual-LSP Settings & Index Command:**
  - Added `prismcop.navigation.enabled` (default `true`), `prismcop.navigation.hover.enabled` (default `true`), `prismcop.navigation.maxFiles` (default `5000`), and `prismcop.navigation.indexTests` (default `false`, skipping `*_spec.rb` / `*_test.rb` in background walks while preserving shared `spec/support/**` and `test/support/**` helpers).
  - Added **`PrismCop: Rebuild Symbol Index`** (`prismcop.rebuildIndex` / `prismcop/rebuildIndex`) command (deleting the persisted disk snapshot and running a fresh scan) and `**/*.rb` file watcher.

## [0.3.1] - 2026-12-08

### Added

- **Single-Window Multi-Project Resolution & Windows Path Safety:**
  - Enhanced upward per-file project root discovery (`findProjectRoot`) and per-project config caching so opening a single parent folder containing multiple Ruby/Rails repositories (e.g., Ruby `2.1.5`, `2.6.3`, `3.2.2`, and `4.0.10`) resolves each project's independent `TargetRubyVersion`, `TargetRailsVersion`, and config overrides automatically with zero restart.
  - Added `normalizePosixPath` and Windows drive-letter path/URI normalization (`file:///C:/...` and backslash paths) so `Include`/`Exclude` globs behave identically across Windows, macOS, and Linux.
  - Added `.prismcop_todo.yml` to live config file watching (`DidChangeWatchedFiles` and client `FileSystemWatcher`) for instant cache invalidation and re-validation.
- **Ruby `4.0+` Support:** Verified unclamped `TargetRubyVersion` (`4.0` / `4.0.x`) resolution and audited all `SyntaxCompat/*` rules against Ruby `4.0` syntax (`it`, endless methods, pattern matching, anonymous `&` block forwarding) with zero false compatibility warnings.
- **Legacy Repo Onboarding (`inherit_from` & CLI `--auto-gen-config`):**
  - Enhanced `inherit_from` resolution (single path or array, cycle detection, deduplicated POSIX `Exclude` union merging by default, and non-fatal warnings for missing inherited files).
  - Added standalone CLI `--auto-gen-config` flag to generate `.prismcop_todo.yml` (ignoring stale todo exclusions) and non-destructively wire `inherit_from: .prismcop_todo.yml` into `.prismcop.yml`.
- **Guardrail Cops & Original Mentorship Guides (59 Total Cops):**
  - Added **`Rails/HttpPositionalArguments`** (`Warning`, `minRailsVersion: 5.0`, scoped to `spec/**/*` and `test/**/*`) with safe auto-correction (`get :show, id: 1` → `get :show, params: { id: 1 }`), `routes.draw` / receiver guards, and mentorship guide (`docs/cops/rails/http_positional_arguments.md`).
  - Upgraded **`Lint/RescueException`** to exempt explicit bare `raise` re-raises, explain `SystemExit`/`SignalException`/`Interrupt` shutdown traps, and link to `docs/cops/lint/rescue_exception.md`.
- **Editor Ergonomics & Packaging Hygiene:**
  - Guaranteed deterministic Quick Fix ordering with primary safe auto-fixes (`isPreferred: true`) always first, ahead of unsafe fixes and inline disable actions.
  - Added **`PrismCop: Restart Server`** (`prismcop.restartServer`) command to cleanly restart the language server and refresh the Status Bar.
  - Added `"package:vsix"` npm script and updated `.vscodeignore` so `docs/cops/**` and `docs/images/**` are packaged in the VSIX while keeping tests, Docker files, and specs excluded.

## [0.3.0] - 2026-12-07

### Added

- **Save-Time Code Analyzer, Formatter & Live Status Bar (RuboCop LSP Parity):**
  - Added `prismcop.autocorrect` (default `true`, runs multi-pass auto-corrections on save via `willSaveWaitUntil`), `prismcop.safeAutocorrect` (default `true`, safe-only `-a` vs. all `-A` fixes), and `prismcop.lintMode` (default `false`, runs only `Lint/*` and `Security/*` cops).
  - Implemented LSP `textDocument/formatting` (`onDocumentFormatting`) for **Format Document** and `editor.formatOnSave`.
  - Added a live Status Bar indicator (`PrismCop: ✓` / `PrismCop: ⚠ N`) in the VS Code/Antigravity client updating immediately on open, edit, and save.
- **Full 11-Department Coverage & Version-Gated Engine (58 Total Cops, Zero New Dependencies):**
  - **Version Gating:** Added `TargetRailsVersion` (`3.2`–`8.x`) auto-detection (`prismcop.targetRailsVersion`, `--target-rails-version`, `.prismcop.yml`/`.rubocop.yml`, `Gemfile.lock`, `Gemfile`) alongside `TargetRubyVersion` (`2.1`–`3.4+`), `minRailsVersion` gating in `LintEngine` (with `--only` override), and silent tolerance of unknown third-party `.rubocop.yml` keys (`RSpec/*`, `FactoryBot/*`, etc.).
  - **Naming (`Naming/*`):** `Naming/MethodName`, `Naming/ClassAndModuleCamelCase`, `Naming/ConstantName`, and `Naming/PredicatePrefix`.
  - **Bundler & Gemspec:** `Bundler/DuplicatedGem` and `Gemspec/RequiredRubyVersion`.
  - **Metrics:** `Metrics/CyclomaticComplexity` (configurable `Max`, default `10`).
  - **Save-Time Unused Code & Layout:** `Lint/UnusedMethodArgument` (safe `_` prefix on positional/rest/block params), `Lint/UnusedBlockArgument` (safe `_` prefix), `Lint/UselessAssignment`, `Lint/UnreachableCode`, `Lint/Void`, `Layout/TrailingEmptyLines` (safe final newline normalization), `Style/HashSyntax` (safe `:foo => bar` → `foo: bar`), and `Style/GuardClause`.
  - **Junior-Dev Guardrails:** `Lint/SuppressedException`, `Lint/DuplicateMethods`, `Lint/PredicateReturn`, `Rails/HasManyOrHasOneDependent` (default `app/models/**`, exempts `through:`), `Rails/EnumHash` (`minRailsVersion: 4.1`), `Rails/Blank` (safe `!x.present?` → `x.blank?`), and `Rails/Present` (safe `!x.blank?` → `x.present?`).
  - **Documentation:** `Style/Documentation` and `Style/DocumentationMethod` (scoped by default to `app/services/**`, `app/operations/**`, and `app/queries/**`; exempts `initialize`).
  - **Security:** `Rails/OutputSafety`, `Rails/PermitAllParameters` (`minRailsVersion: 4.0`), `Security/Open`, and enhanced `Security/Eval` (catching dynamic `instance_eval` / `class_eval` / `binding.eval` while allowing block forms).
  - **Rails Query & Performance:** `Rails/WhereExists` (safe auto-fix for Hash/Array `.where(...).exists?` → `.exists?(...)`), enhanced `Rails/FindEach` (safe auto-fix for `.all.each` → `.find_each`), and enhanced `Rails/Pluck` (supporting `.map(&:attr)` and `.map { |x| x.attr }` on ActiveRecord scopes).
  - **Rails Correctness & Maintainability:** `Rails/SkipsModelValidations`, `Rails/TimeZone` (safe `Time.current` / `Date.current` / `Time.zone.parse` auto-fixes), `Rails/EnvironmentVariableAccess`, and refined `Rails/SaveBang` (default-scoped to services, jobs, workers, and operations).
- **Educational `codeDescription` Links & Bad-vs-Good Guides:** Added `docSlug` rule metadata, attached clickable LSP `Diagnostic.codeDescription.href` URLs, and published 37 concise **Why This Matters / Bad / Good** guides under `docs/cops/`.
- **Zero-Dependency Document Symbol Outline (`textDocument/documentSymbol`):** Implemented AST-based Outline & Breadcrumbs navigation in `server/src/symbols.ts` covering modules, classes (with superclass details), instance/singleton methods (with parameter signatures), and Rails DSL declarations (`scope`, `before_action`, `after_action`, `around_action`, `has_many`, `has_one`, `belongs_to`, `validates`, `validate`), reusing cached Prism ASTs.
- **Zero-Dependency CLI Cache & Multi-Core Parallelism:**
  - Added SHA-256 content-hash caching (`cli/src/cache.ts`, `.prismcop_cache`) keyed on PrismCop version, canonicalized effective config, relative path, and file content, with `--cache` / `--no-cache` and `--cache-file <path>` flags (automatically bypassed for `-a` and `--stdin`).
  - Added multi-core `node:worker_threads` parallel execution (`cli/src/worker.ts`, `dist/cli-worker.js`) auto-activating up to `min(CPUs, 8)` workers at `>= 32` uncached files (override with `--parallel <n>` or `--parallel 1` to disable).

### Fixed

- Hardened config discovery (stopping upward traversal at `.git` boundaries), per-subproject CLI config resolution, strict malformed YAML exit code `2`, multibyte UTF-8 offset handling in `Style/FrozenStringLiteralComment`, `Performance/Detect` `.last` rewrite safety (`reverse_each.detect`, unsafe), multi-pass CLI auto-correct convergence, tab-aligned caret frames, heredoc opening-line trailing whitespace detection, and WASI `ExperimentalWarning` suppression in bundled CLI and worker threads.

## [0.2.0] - 2026-12-06

### Added

- **Zero-Ruby CI CLI (`prismcop` / `dist/cli.js`):** Standalone executable bundled with `@ruby/prism` WASM sharing the exact LSP linting engine, supporting `--format text|json|github` (with `^^^` caret frames and `GITHUB_ACTIONS` auto-detection), `--auto-correct` (`-a`), `--only`, `--except`, `--config`, `--target-ruby-version`, `--fail-level`, `--no-color`, `--stdin`, and standard RuboCop exit codes (`0`, `1`, `2`).
- **6 New Cops with Safe Auto-Fixes:** `Style/FrozenStringLiteralComment`, `Layout/TrailingWhitespace`, `Style/RedundantReturn`, `Performance/Detect`, `Performance/Count`, and `Performance/FlatMap`.
- **Enhanced LSP Quick-Fixes:** Safe multi-line expansion auto-fix for `SyntaxCompat/EndlessMethod` and universal `Disable <Cop/Name> for this line` quick-fix action on every suppressible diagnostic.
- **Configuration & Directive Parity:** Added `.prismcop.yml` discovery (taking precedence over `.rubocop.yml`), `prismcop.configPath` setting, `# prismcop:disable` / `# prismcop:enable` / `# prismcop:todo` directives, per-cop `EnforcedStyle` options, and expanded default exclusions (`vendor/**`, `node_modules/**`, `tmp/**`, `log/**`, `db/schema.rb`, `bin/**`, `.git/**`).
- **CI End-to-End Verification:** Updated GitHub Actions workflow to verify `dist/cli.js` and run `node dist/cli.js --format github test/fixtures/` on every push/PR.

## [0.1.2] - 2026-12-06

### Added

- Real-time Ruby syntax error diagnostics (`Lint/Syntax`) mapped directly from `@ruby/prism` `parseResult.errors` (including unclosed `def`, class, module, and block definitions) while keeping fault-tolerant rule execution intact.

## [0.1.1] - 2026-12-06

### Added

- Added PrismCop extension logo icon.

## [0.1.0] - 2026-12-06

### Added

- Zero-dependency Ruby & Ruby on Rails Language Server powered by `@ruby/prism` WebAssembly (`~2.1.0`).
- Multi-Ruby target version detection (`2.1` through `3.4+`) across VS Code resource settings, `.rubocop.yml`, `.ruby-version`, `.tool-versions`, `Gemfile.lock`, and `Gemfile`.
- `.rubocop.yml` compatibility including local `inherit_from` (`.rubocop_todo.yml`), `AllCops.Exclude`, default vendor/tmp/git exclusions, per-cop `Exclude`/`Include` globs, department-level disables, `Severity` overrides, and `!ruby/*` YAML tag tolerance.
- Inline `# rubocop:disable`, `# rubocop:enable`, and `# rubocop:todo` support for individual cops, departments, and `all`.
- Iterative stack-safe single-pass AST engine with per-rule fault isolation and UTF-8 byte-to-UTF-16 range mapping.
- 20 curated rules across `SyntaxCompat/*`, `Lint/*`, `Rails/*`, and `Security/*`.
- Document-versioned `TextDocumentEdit` quick-fixes with safe/unsafe separation (`prismcop.fixAll.includeUnsafe`).
