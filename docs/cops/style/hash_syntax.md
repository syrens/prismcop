# `Style/HashSyntax`

## Why This Matters

Ruby 1.9+ shorthand symbol keys (`key: value`) are shorter, easier to scan, and consistent with keyword arguments across modern Ruby and Rails codebases.

## Bad

```ruby
user = { :name => "Ada", :role => :admin }
```

## Good

```ruby
user = { name: "Ada", role: :admin }
```
