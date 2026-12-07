# `Lint/AssignmentInCondition`

## Why This Matters

Writing `if user = find_user` instead of `if user == find_user` is a frequent typo. Wrapping intentional assignments in parentheses (`if (user = find_user)`) tells readers the assignment was deliberate.

## Bad

```ruby
if user = User.find_by(id: id)
  greet(user)
end
```

## Good

```ruby
if (user = User.find_by(id: id))
  greet(user)
end
```
