# `Naming/ClassAndModuleCamelCase`

## Why This Matters

Ruby autoloaders (including Rails Zeitwerk) expect class and module names in `CamelCase` (`UserService`, `ApiV2`). Underscores in constant names break autoloading conventions and reduce readability.

## Bad

```ruby
class User_Service
end

module Api_V2
end
```

## Good

```ruby
class UserService
end

module ApiV2
end
```
