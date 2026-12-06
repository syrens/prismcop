# Changelog

All notable changes to **PrismCop** will be documented in this file.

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
