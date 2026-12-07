# `Rails/Pluck`

## Why This Matters

Calling `.map(&:column)` on an ActiveRecord relation fetches all columns and instantiates full ActiveRecord model objects just to extract a single attribute. `.pluck(:column)` selects only that column in SQL and returns raw values directly.

## Bad

```ruby
emails = User.where(active: true).map(&:email)
```

## Good

```ruby
emails = User.where(active: true).pluck(:email)
```
