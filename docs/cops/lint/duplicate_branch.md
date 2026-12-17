# `Lint/DuplicateBranch`

## Why This Matters

Identical bodies across two branches of an `if`/`elsif`/`else` or `case`/`when` statement usually indicate either a copy-paste bug (one branch was meant to execute different logic) or redundant conditions that should be combined for clarity.

## Bad

```ruby
if user.admin?
  grant_access
elsif user.owner?
  grant_access
end
```

## Good

```ruby
if user.admin? || user.owner?
  grant_access
end
```
