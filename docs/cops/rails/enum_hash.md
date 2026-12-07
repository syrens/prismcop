# `Rails/EnumHash`

## Why This Matters

Array-backed ActiveRecord enums map symbols to database integers by array index (`0, 1, 2...`). Inserting or reordering an entry later silently remaps existing rows in production to the wrong status.

## Bad

```ruby
class Order < ApplicationRecord
  enum status: [:draft, :published]
  enum :fulfillment, %i[pending shipped]
end
```

## Good

```ruby
class Order < ApplicationRecord
  enum status: { draft: 0, published: 1 }
  enum :fulfillment, { pending: 0, shipped: 1 }
end
```
