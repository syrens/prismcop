# `Security/Open`

## Why This Matters

`Kernel#open` and `URI.open` with dynamic strings can execute arbitrary shell commands if the value starts with `|` (command injection) or request internal cloud metadata endpoints (SSRF). Use explicit file or HTTP APIs instead.

## Bad

```ruby
body = open(params[:url]).read
data = URI.open("https://#{host}/report").read
```

## Good

```ruby
uri = URI.parse(validated_url)
body = Net::HTTP.get(uri)
content = File.read(safe_path)
```
