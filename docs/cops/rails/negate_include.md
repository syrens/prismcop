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

## Rails Version

Requires **Rails `>= 3.1`** (`ActiveSupport` `Enumerable#exclude?` / `String#exclude?` was introduced in Rails 3.1). PrismCop automatically detects the project's Rails version from `AllCops.TargetRailsVersion` in `.prismcop.yml`/`.rubocop.yml`, `Gemfile.lock`, or `Gemfile` and skips this cop on Rails `< 3.1` and non-Rails Ruby projects.
