# `Rails/DuplicateAssociation`

## Why This Matters

When an ActiveRecord model declares two associations with the same name (`has_many :items` defined twice), Rails does not raise an error—the second declaration silently overwrites the first, dropping options like `dependent: :destroy`, scopes, or `class_name:` from the earlier definition.

## Bad

```ruby
class Order < ApplicationRecord
  has_many :items, dependent: :destroy
  has_many :items
end
```

## Good

```ruby
class Order < ApplicationRecord
  has_many :items, dependent: :destroy
end
```
