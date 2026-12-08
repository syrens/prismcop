# `Lint/RescueException`

## Why This Matters

In Ruby's exception hierarchy, `Exception` is the root ancestor of not only application errors (`StandardError`) but also low-level runtime signals and interpreter failures such as `SystemExit`, `SignalException` (`SIGTERM`), `Interrupt` (`Ctrl+C`), `NoMemoryError`, and `SyntaxError`.

Swallowing `Exception` prevents background workers (such as Sidekiq) and web servers from shutting down cleanly and hides catastrophic VM errors. Rescue `StandardError` (or use a bare `rescue`) unless you are explicitly performing cleanup or telemetry and immediately re-raising with a bare `raise`.

## Bad

```ruby
begin
  perform_work
rescue Exception => e
  Rails.logger.error(e.message)
end
```

## Good

```ruby
begin
  perform_work
rescue StandardError => e
  Rails.logger.error(e.message)
end

# Also acceptable when re-raising after cleanup or reporting:
begin
  perform_work
rescue Exception => e
  ErrorTracker.notify(e)
  raise
end
```
