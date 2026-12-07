# `Naming/MethodName`

## Why This Matters

Idiomatic Ruby uses `snake_case` for all method names (aside from built-in operators like `==`, `[]`, and `<<`). Mixing `camelCase` methods from other languages makes APIs inconsistent and harder to discover.

## Bad

```ruby
def calculateTotal(order)
  order.subtotal
end
```

## Good

```ruby
def calculate_total(order)
  order.subtotal
end
```
