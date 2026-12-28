# Security/IoMethods

## Why This Matters

`IO.popen` spawns an external process, and `IO.read`/`binread`/`readlines`/`foreach`/`write`/`binwrite` accept leading-pipe (`"|cmd"`) command strings just like `Kernel#open`. Passing dynamic or pipe-prefixed input creates command-injection and arbitrary file-access risks.

## Bad

```ruby
IO.read(params[:path])
IO.read("|whoami")
IO.write(target_path, payload)
IO.popen("ls #{dir}")
IO.popen("ls")
```

## Good

```ruby
File.read(safe_path)
File.write(safe_path, payload)
IO.popen(["ls", dir]) # or Open3.capture2("ls", dir)
```

Static non-pipe literals like `IO.read("config.yml")` are skipped to match `Security/Open`. `File.*` and `IO.sysopen` are excluded.
