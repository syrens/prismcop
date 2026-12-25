# Rails/PluckInWhere

## Why This Matters

Calling `.pluck(:id)` inside `.where(...)` executes **two** SQL queries and allocates an intermediate Ruby `Array` in memory (which can grow huge on large tables). Switching to `.select(:id)` keeps the work inside a single SQL subquery with lower latency and zero extra heap pressure.

## Bad

```ruby
Order.where(user_id: User.active.pluck(:id))
Order.where.not(user_id: User.suspended.pluck(:id))
Order.where("user_id IN (?)", User.active.pluck(:id))
```

## Good

```ruby
Order.where(user_id: User.active.select(:id))
Order.where.not(user_id: User.suspended.select(:id))
Order.where("user_id IN (?)", User.active.select(:id))
```

## Auto-Fix Safety

- **Safe (`safe: true`)** when the `pluck` receiver chain is rooted at a constant (e.g., `User.active.pluck(:id)`), with no `&.` safe navigation and no overlapping comments.
- **Unsafe (`safe: false`)** when the receiver is a local variable or method call (e.g., `users.pluck(:id)`), because `Enumerable#pluck` differs from `Array#select`.

## Version Gate

Active on Rails projects with `TargetRailsVersion >= 3.2` (or unknown Rails version inside `app/`).
