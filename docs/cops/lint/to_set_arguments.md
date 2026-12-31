# Lint/ToSetArguments

## Why This Matters

Passing a target class or constructor arguments to `Enumerable#to_set` (e.g., `items.to_set(SortedSet)`) is deprecated in Ruby 4.0 and removed in Ruby 4.1. Block-only calls (`items.to_set { |x| x.id }` and `items.to_set(&:id)`) remain valid.

## Bad

```ruby
items.to_set(SortedSet)
items&.to_set(CustomSet, :opt)
```

## Good

```ruby
SortedSet.new(items)
Set.new(items)
items.to_set
items.to_set(&:id)
items.to_set { |item| item.name }
```
