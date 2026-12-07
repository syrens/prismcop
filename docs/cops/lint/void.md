# `Lint/Void`

## Why This Matters

Literals, bare variable reads, or pure comparisons (`a == b`, `x + 1`) placed in non-final positions discard their computed value and often hide a typo (such as `==` instead of `=`).

## Bad

```ruby
def compute(x)
  x + 1
  x == 5
  x * 2
end
```

## Good

```ruby
def compute(x)
  x += 1
  return 0 if x == 5

  x * 2
end
```
