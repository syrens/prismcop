# `Rails/Blank`

## Why This Matters

Using `x.blank?` instead of `!x.present?` avoids double negation and reads more naturally in Ruby on Rails codebases.

## Bad

```ruby
return if !user.email.present?
```

## Good

```ruby
return if user.email.blank?
```
