# Lint/ObjectSpaceId2Ref

## Why This Matters

`ObjectSpace._id2ref` looks up an arbitrary Ruby object by numeric `object_id`. It is unsafe across object recycling, deprecated in Ruby 4.0, and removed in Ruby 4.1.

## Bad

```ruby
obj = ObjectSpace._id2ref(id)
obj = ::ObjectSpace._id2ref(id)
```

## Good

```ruby
# Prefer keeping a direct reference or mapping in a Hash.
# Note: ObjectSpace::WeakMap requires object keys on Ruby < 3.3 (not Integer IDs).
registry = {}
registry[key] = obj
```
