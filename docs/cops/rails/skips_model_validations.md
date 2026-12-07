# `Rails/SkipsModelValidations`

## Why This Matters

Methods like `update_all`, `update_column`, `delete_all`, and `touch` write directly to SQL, bypassing ActiveRecord validations, callbacks, and optimistic locking. Use them only when you explicitly intend to skip model invariants.

## Bad

```ruby
user.update_column(:email, params[:email])
Order.where(expired: true).delete_all
```

## Good

```ruby
user.update!(email: params[:email])
Order.where(expired: true).destroy_all
```
