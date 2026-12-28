# Lint/ReturnInVoidContext

## Why This Matters

Ruby ignores values returned from `initialize` and attribute setter methods (`def foo=`). Writing `return expr` inside these methods usually signals a mistake or dead expression.

## Bad

```ruby
class User
  def initialize(name)
    return nil unless name
    @name = name
  end

  def name=(value)
    return false if value.blank?
    @name = value
  end
end
```

## Good

```ruby
class User
  def initialize(name)
    return unless name
    @name = name
  end

  def name=(value)
    return if value.blank?
    @name = value
  end
end
```

Bare `return`, `def []=`, comparison methods (`==`, `!=`, `===`, `<=`, `>=`), `def self.initialize`, and `return` inside nested `def` / lambdas are allowed.
