# `Lint/UselessAssignment`

## Why This Matters

Assigning a local variable that is never read—or immediately overwritten before being read—usually signals a logic bug, typo, or leftover refactoring artifact.

## Bad

```ruby
def total(price)
  discount = price * 0.1
  price
end
```

## Good

```ruby
def total(price)
  discount = price * 0.1
  price - discount
end
```
