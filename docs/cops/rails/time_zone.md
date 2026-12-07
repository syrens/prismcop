# `Rails/TimeZone`

## Why This Matters

`Time.now`, `Date.today`, and `Time.parse` use the host operating system's local clock rather than `config.time_zone`, causing subtle off-by-hours bugs across developer laptops, CI runners, and UTC production servers.

## Bad

```ruby
expires_at = Time.now + 1.hour
today = Date.today
parsed = Time.parse(input)
```

## Good

```ruby
expires_at = Time.current + 1.hour
today = Date.current
parsed = Time.zone.parse(input)
```
