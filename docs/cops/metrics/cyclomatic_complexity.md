# `Metrics/CyclomaticComplexity`

## Why This Matters

Methods with too many branching paths (`if`, `elsif`, `when`, `&&`, `||`, `rescue`, loops) are hard to reason about, expensive to test exhaustively, and prone to subtle edge-case regressions. Extract cohesive helper methods or policy objects to keep complexity low.

## Bad

```ruby
def route_ticket(ticket)
  if ticket.urgent? && ticket.vip?
    # ... 10+ branches ...
  end
end
```

## Good

```ruby
def route_ticket(ticket)
  return escalate_vip(ticket) if ticket.urgent? && ticket.vip?

  assign_standard_queue(ticket)
end
```
