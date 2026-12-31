# Lint/Ruby2Keywords

## Why This Matters

`ruby2_keywords` was a Ruby 2.7 migration shim for forwarding keyword arguments through `*args`. It is deprecated in Ruby 4.1 and scheduled for removal in Ruby 4.4.

## Bad

```ruby
def wrap(*args)
  target(*args)
end
ruby2_keywords :wrap
```

## Good

```ruby
def wrap(...)
  target(...)
end

def wrap_explicit(*args, **kwargs, &block)
  target(*args, **kwargs, &block)
end
```
