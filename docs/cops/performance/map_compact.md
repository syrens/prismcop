# Performance/MapCompact

## Why This Matters

Chaining `.map { ... }.compact` allocates an intermediate array filled with `nil` values before scanning it a second time to strip `nil`s. Ruby `2.7+` provides `Enumerable#filter_map` to transform and filter in a single pass.

## Bad

```ruby
users.map { |user| user.email if user.active? }.compact
users.collect(&:nickname).compact
```

## Good

```ruby
users.filter_map { |user| user.email if user.active? }
users.filter_map(&:nickname)
```

## Auto-Fix Safety

**Unsafe (`safe: false`)** — `filter_map` drops both `nil` **and** `false`, whereas `.map.compact` keeps `false`. PrismCop offers `filter_map` as a manual Quick Fix (`Cmd + .`) so save-time auto-fix never silently changes boolean-producing blocks.

## Version Gate

Active when `TargetRubyVersion >= 2.7`.
