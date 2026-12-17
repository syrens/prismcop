# `Rails/WhereNot`

## Why This Matters

Writing raw SQL negation strings like `.where("deleted_at IS NOT NULL")` or `.where("status != ?", "archived")` is harder to read, bypasses ActiveRecord's column quoting/type casting, and ties queries to SQL syntax. Using `.where.not(...)` expresses intent declaratively and keeps queries portable.

## Bad

```ruby
User.where("deleted_at IS NOT NULL")
Order.where("status != ?", "archived")
Order.where("status <> ?", "archived")
```

## Good

```ruby
User.where.not(deleted_at: nil)
Order.where.not(status: "archived")
```

## Rails Version

Requires **Rails `>= 4.0`** (`ActiveRecord::QueryMethods#where.not` was introduced in Rails 4.0). PrismCop automatically detects the project's Rails version from `AllCops.TargetRailsVersion` in `.prismcop.yml`/`.rubocop.yml`, `Gemfile.lock`, or `Gemfile` and skips this cop on Rails `< 4.0` and non-Rails Ruby projects.
