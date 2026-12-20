# `Rails/MultipleRoutePaths`

## Why This Matters

Passing multiple paths to a single `get`, `post`, `put`, `patch`, `delete`, or `match` call obscures which URL helpers are generated and makes route options harder to audit. Declaring one route path per line keeps `config/routes.rb` readable and predictable.

## Bad

```ruby
get "/users", "/members", to: "users#index"
get ["/users", "/members"], to: "users#index"
get %w[/users /members], to: "users#index"
```

## Good

```ruby
get "/users", to: "users#index"
get "/members", to: "users#index"
```
