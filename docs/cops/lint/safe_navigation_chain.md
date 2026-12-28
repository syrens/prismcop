# Lint/SafeNavigationChain

## Why This Matters

Chaining a regular method call (`.c`), binary operator (`+ c`), or index access (`[0]`) directly after safe navigation (`&.`) still raises `NoMethodError` whenever the safe-navigation receiver evaluates to `nil`.

## Bad

```ruby
user&.profile.name
user&.score + 10
user&.tags[0]
```

## Good

```ruby
user&.profile&.name
user&.score&.+(10) # or (user&.score || 0) + 10
user&.tags&.[](0)
user&.profile.nil?
user&.profile.present?
```

Standard `NilClass` / ActiveSupport methods (`nil?`, `present?`, `blank?`, `presence`, `try`, `try!`, `to_s`, `to_i`, `to_f`, `to_a`, `to_h`, `inspect`, `==`, `!=`, `!`, etc.) are allowed.
