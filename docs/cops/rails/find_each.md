# `Rails/FindEach`

## Why This Matters

Calling `.each` on an ActiveRecord query instantiates every matching record into Ruby memory at once, which can trigger out-of-memory crashes in production background jobs. `find_each` fetches records in fixed-size batches (default 1,000).

## Bad

```ruby
User.all.each { |user| UserMailer.digest(user).deliver_later }
User.where(active: true).each { |user| sync(user) }
```

## Good

```ruby
User.find_each { |user| UserMailer.digest(user).deliver_later }
User.where(active: true).find_each { |user| sync(user) }
```
