# Lint/RedundantCopDisableDirective

## Why This Matters

Stale `# rubocop:disable` or `# prismcop:disable` comments linger after code is refactored, hiding intent and suppressing future real bugs.

## Bad

```ruby
# rubocop:disable Lint/Debugger -- legacy debug
puts "clean code"
```

## Good

```ruby
puts "clean code"
```

Only known PrismCop cops and departments that are **active** for the file's detected Ruby/Rails version and effective config are flagged. Unknown third-party RuboCop cop names (e.g., `Metrics/AbcSize`, `RSpec/*`) are ignored.
