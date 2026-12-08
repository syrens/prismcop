# `Rails/HttpPositionalArguments`

## Why This Matters

Rails 5.0 deprecated positional hash arguments in controller and integration test helpers (`get`, `post`, `put`, `patch`, `delete`, `head`), and Rails 5.1+ removed them completely. Passing parameters or headers positionally raises `ArgumentError` on modern Rails versions and makes it unclear which hash holds request parameters versus headers or session data.

Using explicit keyword arguments (`params:`, `headers:`, `env:`, `as:`, `xhr:`) keeps test suites compatible with Rails 5+ and makes request intent immediately readable.

## Bad

```ruby
get :show, id: user.id
post :create, { user: { name: 'Ada' } }
get '/api/users', { active: true }, { 'Authorization' => 'Bearer token' }
```

## Good

```ruby
get :show, params: { id: user.id }
post :create, params: { user: { name: 'Ada' } }
get '/api/users', params: { active: true }, headers: { 'Authorization' => 'Bearer token' }
```
