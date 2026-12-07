# `Rails/EnvironmentVariableAccess`

## Why This Matters

Scattering raw `ENV[...]` lookups across models, controllers, services, and jobs makes required configuration hard to discover, harder to stub in tests, and prone to silent `nil` errors when an environment variable is misspelled.

## Bad

```ruby
api_key = ENV['STRIPE_API_KEY']
timeout = ENV.fetch('HTTP_TIMEOUT', 5)
```

## Good

```ruby
api_key = Rails.application.credentials.dig(:stripe, :api_key)
timeout = AppConfig.http_timeout
```
