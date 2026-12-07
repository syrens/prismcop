# `Lint/UnusedBlockArgument`

## Why This Matters

Declaring block variables that are never referenced adds visual noise and can hide bugs where the wrong variable was used inside the block. Prefix unused block parameters with `_`.

## Bad

```ruby
users.each_with_index do |user, index|
  notify(user)
end
```

## Good

```ruby
users.each_with_index do |user, _index|
  notify(user)
end
```
