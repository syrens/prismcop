# `Style/GuardClause`

## Why This Matters

Returning early with a guard clause flattens indentation and keeps the main "happy path" logic aligned at the left margin, making methods significantly easier to read.

## Bad

```ruby
def send_receipt(order)
  if order.paid?
    ReceiptMailer.confirm(order).deliver_later
    order.mark_receipt_sent!
  end
end
```

## Good

```ruby
def send_receipt(order)
  return unless order.paid?

  ReceiptMailer.confirm(order).deliver_later
  order.mark_receipt_sent!
end
```
