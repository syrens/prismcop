# `Bundler/DuplicatedGem`

## Why This Matters

Declaring the same gem more than once in a `Gemfile` causes Bundler warnings, confusing version constraint overrides, and subtle dependency resolution issues across environments.

## Bad

```ruby
gem "rails", "~> 7.1"
gem "pg"
gem "rails", "~> 7.1"
```

## Good

```ruby
gem "rails", "~> 7.1"
gem "pg"
```
