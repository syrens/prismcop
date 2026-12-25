# Rails/ReversibleMigration

## Why This Matters

ActiveRecord cannot automatically reverse certain schema calls inside `def change`. Running `bin/rails db:rollback` raises `ActiveRecord::IrreversibleMigration`, slowing down rollbacks and incident recovery.

## Bad

```ruby
class UpdateUsers < ActiveRecord::Migration[7.1]
  def change
    execute "UPDATE users SET active = true"
    change_column :users, :bio, :text
    change_column_default :users, :role, "member"
    remove_column :users, :legacy_code
    remove_foreign_key :orders
    drop_table :old_logs
  end
end
```

## Good

```ruby
class UpdateUsers < ActiveRecord::Migration[7.1]
  def change
    reversible do |dir|
      dir.up { execute "UPDATE users SET active = true" }
    end

    change_column_default :users, :role, from: nil, to: "member"
    remove_column :users, :legacy_code, :string
    remove_foreign_key :orders, :users
    drop_table :old_logs do |t|
      t.string :payload
    end
  end
end
```

Alternatively, define explicit `def up` and `def down` methods.

## Auto-Fix

Diagnostic-only — reversing previous column types, defaults, or raw SQL requires explicit developer intent.
