# Lint/AmbiguousAssignment

## Why This Matters

Writing `x =- 1`, `x =+ 1`, `x =* y`, or `x =! flag` with no space after `=` looks like a typo for a compound assignment (`-=`, `+=`, `*=`, `!=`), making code harder to review and error-prone.

## Bad

```ruby
x =- 1
x =+ 1
x =* y
x =! flag
user.age =-1
data[:count] =- 1
```

## Good

```ruby
x = -1
x -= 1
x = +1
x = *y
x = !flag
```

Default method parameters (`def foo(a=-1)`), symmetric compact assignments (`x=-1`, `a.b=-1`, `a[:k]=-1`), stabby lambdas (`x =-> { 1 }`), properly spaced assignments (`x = -1`), and comparisons (`x == -1`, `x != 1`) are allowed.
