# `Rails/SaveBang`

## Why This Matters

In services and background jobs, unchecked `.save`, `.create`, or `.update` calls return `false` on validation failure without raising an error—causing silent data loss and partial transactions. Use the bang variants (`save!`, `create!`, `update!`) when the return value is not checked.

## Bad

```ruby
def call(user)
  user.update(status: :active)
  send_welcome_email(user)
end
```

## Good

```ruby
def call(user)
  user.update!(status: :active)
  send_welcome_email(user)
end
```
