# Rails/StrongParametersExpect

## Why This Matters

Rails `8.0` introduced `params.expect` as a stricter, type-safe replacement for `params.require(:key).permit(...)`. `params.expect` validates expected Hash/Array shapes directly and avoids silent coercion or unexpected scalar errors (`NoMethodError` / `ParameterMissing` edge cases).

## Bad

```ruby
params.require(:user).permit(:email, :name)
self.params.require(:order).permit(:status)
```

## Good

```ruby
params.expect(user: [:email, :name])
params.expect(order: [:status])
```

## Auto-Fix

Diagnostic-only — nested `*_attributes` require double-bracket syntax and `params.expect` behaves differently on non-Hash scalar values.

## Version Gate

Active on Rails projects with `TargetRailsVersion >= 8.0`.
