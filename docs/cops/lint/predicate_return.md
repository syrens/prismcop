# `Lint/PredicateReturn`

## Why This Matters

In Ruby, a trailing `?` promises callers that a method returns a boolean (`true`/`false`). Returning a non-boolean literal like `"test"` or `42` from `def sample?` misleads callers, while a pure boolean method without `?` hides its predicate intent.

## Bad

```ruby
def sample?
  "test"
end

def admin
  role == "admin"
end
```

## Good

```ruby
def sample
  "test"
end

def admin?
  role == "admin"
end
```
