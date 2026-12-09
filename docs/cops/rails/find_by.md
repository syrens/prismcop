# `Rails/FindBy`

## Why This Matters

Calling `.where(...).first` or `.where(...).take` is more verbose than `.find_by(...)` and obscures your intent to fetch a single matching record. ActiveRecord's `find_by` generates the same `LIMIT 1` query directly and reads cleanly. (Chains with an explicit `.order(...)` are skipped because `.first` respects ordering.)

## Bad

```ruby
User.where(email: email).first
Order.where("status = ?", "pending").take
```

## Good

```ruby
User.find_by(email: email)
Order.find_by("status = ?", "pending")
```
