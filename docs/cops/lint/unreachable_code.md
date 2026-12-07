# `Lint/UnreachableCode`

## Why This Matters

Statements placed after an unconditional `return`, `raise`, `break`, or `next` can never execute and usually indicate a misplaced early exit or forgotten cleanup code.

## Bad

```ruby
def process(order)
  return unless order
  raise ArgumentError, "invalid"
  log_processed(order)
end
```

## Good

```ruby
def process(order)
  return unless order
  raise ArgumentError, "invalid" unless order.valid?

  log_processed(order)
end
```
