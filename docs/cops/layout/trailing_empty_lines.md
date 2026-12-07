# `Layout/TrailingEmptyLines`

## Why This Matters

POSIX tools, Git diffs, and Ruby style conventions expect every non-empty source file to terminate with a single trailing newline (`\n`) and no extra blank lines at the end of the file.

## Bad

```ruby
class User
end


```

## Good

```ruby
class User
end
```
