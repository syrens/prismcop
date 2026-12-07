# `Rails/OutputSafety`

## Why This Matters

Calling `.html_safe` or `raw(...)` disables Rails' automatic HTML escaping. If any part of the string comes from user input or external data, attackers can inject arbitrary `<script>` tags (Cross-Site Scripting / XSS).

## Bad

```ruby
"<p>Hello #{user.name}</p>".html_safe
raw(comment.body)
```

## Good

```ruby
tag.p("Hello #{user.name}")
sanitize(comment.body, tags: %w[p b i a])
```
