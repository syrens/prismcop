# `Gemspec/RequiredRubyVersion`

## Why This Matters

Omitting `spec.required_ruby_version` allows RubyGems and Bundler to install your gem on incompatible Ruby versions where modern syntax or standard library APIs fail at runtime.

## Bad

```ruby
Gem::Specification.new do |spec|
  spec.name = "my_gem"
  spec.version = "1.0.0"
end
```

## Good

```ruby
Gem::Specification.new do |spec|
  spec.name = "my_gem"
  spec.version = "1.0.0"
  spec.required_ruby_version = ">= 3.0"
end
```
