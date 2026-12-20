# `Rails/RedirectBackOrTo`

## Why This Matters

Rails 7 introduced `redirect_back_or_to(fallback_location, **options)` as a clearer, more concise replacement for `redirect_back(fallback_location: ..., **options)`, making the fallback destination an explicit required positional argument.

## Bad

```ruby
redirect_back(fallback_location: root_path, notice: "Saved")
redirect_back fallback_location: root_path
```

## Good

```ruby
redirect_back_or_to(root_path, notice: "Saved")
redirect_back_or_to root_path
```

## Rails Version

Requires **Rails `>= 7.0`** (`ActionController::Redirecting#redirect_back_or_to` was introduced in Rails 7.0). PrismCop automatically detects the project's Rails version from `AllCops.TargetRailsVersion`, `Gemfile.lock`, or `Gemfile` and skips this cop on Rails `< 7.0` and non-Rails Ruby projects.
