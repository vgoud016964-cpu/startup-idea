# startup-idea

Image uploads use ImageKit. Set `IMAGEKIT_PRIVATE_KEY` in the Render service environment and keep the key secret.

Admins listed in `ADMIN_EMAILS` sign in without creating MongoDB user accounts. In Render, add a secret environment variable named `ADMIN_PASSWORDS_JSON` containing a JSON object that maps every allowed admin email to its own unique password of at least 12 characters, for example:

```json
{"admin@example.com":"use-a-unique-secret-password"}
```

Do not share or commit admin passwords. Once this variable is configured, admin login uses these Render credentials; member accounts continue to be created through the registration form and stored in MongoDB. No MongoDB changes are required. Until the variable is configured, existing database-backed admin logins continue to work.