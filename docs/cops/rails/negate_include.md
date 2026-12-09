# `Rails/NegateInclude`

## Why This Matters

ActiveSupport adds `Enumerable#exclude?` and `String#exclude?` as the readable positive counterpart to `!collection.include?(item)`. Using `exclude?` eliminates the leading `!` negation, making conditionals faster to scan and harder to misread.

## Bad

```ruby
return if !allowed_roles.include?(user.role)
if !statuses.include?(order.status)
  retry_order
end
```

## Good

```ruby
return if allowed_roles.exclude?(user.role)
if statuses.exclude?(order.status)
  retry_order
end
```
