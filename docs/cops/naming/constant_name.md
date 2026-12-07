# `Naming/ConstantName`

## Why This Matters

Using `SCREAMING_SNAKE_CASE` for value constants makes it immediately obvious when a constant holds configuration data rather than a class or module alias.

## Bad

```ruby
MaxRetries = 3
defaultTimeout = 5
```

## Good

```ruby
MAX_RETRIES = 3
DEFAULT_TIMEOUT = 5
MyAlias = OtherClass
```
