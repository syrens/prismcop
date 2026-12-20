# `Lint/DisableCommentWithoutReason`

## Why This Matters

Bare `# rubocop:disable` or `# prismcop:disable` comments silence warnings without telling future teammates (or AI coding agents) *why* the rule was bypassed. Explaining the reason with `-- <reason>` keeps technical debt accountable and prevents accidental permanent suppressions.

## Bad

```ruby
# rubocop:disable Metrics/CyclomaticComplexity
def process(order)
  # ...
end

puts debug_value # prismcop:disable Rails/Output
```

## Good

```ruby
# rubocop:disable Metrics/CyclomaticComplexity -- legacy state machine pending refactor
def process(order)
  # ...
end

puts debug_value # prismcop:disable Rails/Output -- CLI progress output
```
