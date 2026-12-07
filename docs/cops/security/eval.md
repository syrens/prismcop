# `Security/Eval`

## Why This Matters

Evaluating strings with `eval`, `instance_eval`, or `class_eval` opens the door to arbitrary code execution when any portion of the string is user-influenced, and prevents static analysis tools from checking syntax or references.

## Bad

```ruby
eval("user.#{attr_name}")
User.class_eval("def #{name}; @#{name}; end")
```

## Good

```ruby
user.public_send(attr_name)
User.define_method(name) { instance_variable_get(:"@#{name}") }
```
