# Security/JSONLoad

## Why This Matters

`JSON.load` enables arbitrary class instantiation (`create_additions: true` by default in older Ruby/JSON versions) when given untrusted input, risking remote code execution or unexpected object creation.

## Bad

```ruby
JSON.load(params[:payload])
::JSON.load(raw, nil, create_additions: true)
```

## Good

```ruby
JSON.parse(params[:payload])
```

## Auto-Fix Safety

**Unsafe (`safe: false`, 1-argument calls only)** — `JSON.load` accepts `IO`/`StringIO` objects and `nil`, whereas `JSON.parse` raises `TypeError` on `IO` or `nil`. Calls with 2+ arguments or `create_additions` are diagnostic-only.
