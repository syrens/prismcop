# `Rails/PermitAllParameters`

## Why This Matters

Calling `params.permit!` disables Strong Parameters mass-assignment protection, allowing attackers to overwrite sensitive columns such as `admin`, `role`, or `account_id` simply by adding fields to an HTTP request.

## Bad

```ruby
user.update!(params[:user].permit!)
```

## Good

```ruby
user.update!(params.require(:user).permit(:name, :email))
```
