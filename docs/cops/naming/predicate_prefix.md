# `Naming/PredicatePrefix`

## Why This Matters

In Ruby, the trailing `?` already signals a boolean predicate. Adding `is_`, `has_`, or `have_` prefixes (`is_admin?`, `has_access?`) is redundant and breaks idiomatic Ruby readability.

## Bad

```ruby
def is_admin?
  role == "admin"
end

def has_access?
  permissions.any?
end
```

## Good

```ruby
def admin?
  role == "admin"
end

def access?
  permissions.any?
end
```
