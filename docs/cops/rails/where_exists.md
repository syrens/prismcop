# `Rails/WhereExists`

## Why This Matters

`where(...).present?` loads every matching row into memory just to check if one exists, and `where(...).exists?` can be written more concisely as `exists?(...)`, which runs a lightweight `SELECT 1 ... LIMIT 1` query.

## Bad

```ruby
User.where(email: email).exists?
User.where(active: true).present?
```

## Good

```ruby
User.exists?(email: email)
User.exists?(active: true)
```
