# `Lint/UnusedMethodArgument`

## Why This Matters

Unused method arguments often indicate dead code, forgotten validation, or a typo in the method body. Prefixing intentionally unused parameters with `_` makes the intent explicit to readers and future maintainers.

## Bad

```ruby
def greet(name, locale)
  "Hello, #{name}!"
end
```

## Good

```ruby
def greet(name, _locale)
  "Hello, #{name}!"
end
```
