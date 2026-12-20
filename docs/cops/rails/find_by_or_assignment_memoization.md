# `Rails/FindByOrAssignmentMemoization`

## Why This Matters

In Ruby, `@user ||= User.find_by(...)` only memoizes truthy values. When `find_by` returns `nil` (no matching record), `@user` stays `nil` and every subsequent call re-executes the SQL query. Checking `defined?(@user)` caches `nil` results safely.

## Bad

```ruby
def current_user
  @current_user ||= User.find_by(id: session[:user_id])
end
```

## Good

```ruby
def current_user
  return @current_user if defined?(@current_user)

  @current_user = User.find_by(id: session[:user_id])
end
```

## Rails Version

Requires **Rails `>= 4.0`** (`ActiveRecord::FinderMethods#find_by` was introduced in Rails 4.0). PrismCop automatically detects the project's Rails version from `AllCops.TargetRailsVersion`, `Gemfile.lock`, or `Gemfile` and skips this cop on Rails `< 4.0` and non-Rails Ruby projects.
