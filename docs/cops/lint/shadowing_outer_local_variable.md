# `Lint/ShadowingOuterLocalVariable`

## Why This Matters

Reusing the name of an outer local variable as a block parameter hides the outer variable inside the block body. This often causes subtle bugs when readers expect to mutate or reference the outer value—or accidentally read the block argument instead. Prefix unused parameters with `_` or give the block parameter a distinct name.

## Bad

```ruby
user = current_user
team.members.each do |user|
  notify(user)
end
```

## Good

```ruby
user = current_user
team.members.each do |member|
  notify(member)
end
```
