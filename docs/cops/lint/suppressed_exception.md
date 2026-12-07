# `Lint/SuppressedException`

## Why This Matters

Empty `rescue` blocks and inline `expr rescue nil` swallow unexpected runtime bugs (`NoMethodError`, database disconnects, syntax/type errors) silently, making production incidents extremely difficult to diagnose.

## Bad

```ruby
begin
  sync_account(user)
rescue StandardError
end

parsed = JSON.parse(body) rescue nil
```

## Good

```ruby
begin
  sync_account(user)
rescue Net::ReadTimeout => e
  Rails.logger.warn("Account sync timed out: #{e.message}")
end
```
