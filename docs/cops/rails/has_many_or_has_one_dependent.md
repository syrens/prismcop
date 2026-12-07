# `Rails/HasManyOrHasOneDependent`

## Why This Matters

Without an explicit `:dependent` strategy (`:destroy`, `:delete_all`, `:nullify`, `:restrict_with_error`, etc.), deleting a parent record leaves orphaned foreign keys in the database or triggers unexpected foreign-key constraint errors.

## Bad

```ruby
class Account < ApplicationRecord
  has_many :invoices
  has_one :billing_profile
end
```

## Good

```ruby
class Account < ApplicationRecord
  has_many :invoices, dependent: :destroy
  has_one :billing_profile, dependent: :destroy
end
```
