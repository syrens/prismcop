# `Lint/Debugger`

## Why This Matters

Leftover debugger breakpoints (`binding.pry`, `binding.irb`, `byebug`, `debugger`, `save_and_open_page`) halt CI runs or hang production web workers waiting for interactive TTY input.

## Bad

```ruby
def create
  binding.pry
  User.create!(user_params)
end
```

## Good

```ruby
def create
  User.create!(user_params)
end
```
