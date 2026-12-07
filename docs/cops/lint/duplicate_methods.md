# `Lint/DuplicateMethods`

## Why This Matters

Defining a method twice in the same class or module silently overwrites the first definition, leading to confusing behavior where edits to the earlier implementation appear to have no effect.

## Bad

```ruby
class User
  def full_name
    "#{first_name} #{last_name}"
  end

  def full_name
    first_name
  end
end
```

## Good

```ruby
class User
  def full_name
    "#{first_name} #{last_name}"
  end
end
```
