# Rails/SqlInjection

> **PrismCop-native rule** (not a standard RuboCop cop name). Configurable under `Rails/SqlInjection:` in `.prismcop.yml` / `.rubocop.yml`.

## Why This Matters

String interpolation (`"#{...}"`) inside ActiveRecord query strings or `Arel.sql(...)` lets attacker-controlled input alter SQL structure, leading to SQL injection.

## Bad

```ruby
User.where("email = '#{email}'")
User.where.not("role = '#{role}'")
User.order("#{sort_col} DESC")
User.find_by_sql("SELECT * FROM users WHERE name = '#{name}'")
User.order(Arel.sql("COUNT(#{col})"))
```

## Good

```ruby
User.where("email = ?", email)
User.where(email: email)
User.where("name = #{ActiveRecord::Base.connection.quote(name)}")
User.where("#{User.table_name}.active = true")
```

Interpolations wrapped in `quote`, `quote_column_name`, `sanitize_sql*`, `table_name`, or `quoted_table_name` (and integer/float/symbol literals) are allowed.

## Limitations

- Generic method names (`select`, `execute`, `order`, `group`) are checked heuristically inside Rails contexts without full receiver-type inference, so non-ActiveRecord calls with interpolated strings may occasionally trigger warnings.
