# `Style/Documentation`

## Why This Matters

A short top-level summary above each non-trivial class or module lets teammates understand its responsibility without reading the entire implementation. Clear intent comments also surface design drift early during code review.

## Bad

```ruby
class InvoiceCalculator
  def initialize(invoice)
    @invoice = invoice
  end
end
```

## Good

```ruby
# Calculates tax, discounts, and net totals for customer invoices.
class InvoiceCalculator
  def initialize(invoice)
    @invoice = invoice
  end
end
```
