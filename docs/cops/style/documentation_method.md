# `Style/DocumentationMethod`

## Why This Matters

Service, operation, and query objects form the public business-logic contract of a Rails app. Documenting public entrypoints (`call`, `perform`, `execute`) clarifies expected inputs, side effects, and return values for callers.

## Bad

```ruby
# Charges a customer invoice.
class ChargeInvoice
  def call(invoice, amount_cents:)
    # ...
  end
end
```

## Good

```ruby
# Charges a customer invoice.
class ChargeInvoice
  # @param invoice [Invoice]
  # @param amount_cents [Integer]
  # @return [Payment]
  def call(invoice, amount_cents:)
    # ...
  end
end
```
