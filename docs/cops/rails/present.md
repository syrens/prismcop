# `Rails/Present`

## Why This Matters

Using `x.present?` instead of `!x.blank?` eliminates unnecessary negation and communicates intent clearly.

## Bad

```ruby
send_email(user) if !user.email.blank?
```

## Good

```ruby
send_email(user) if user.email.present?
```
