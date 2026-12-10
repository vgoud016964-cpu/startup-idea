# startup-idea

Product images are stored on the backend's local disk in `uploads/` by default. For Render, attach a persistent disk mounted at `/var/data` and set `UPLOAD_DIR` to `/var/data/uploads`; without a persistent disk, uploaded files are lost when the service restarts or redeploys. Remove the unused `IMAGEKIT_PRIVATE_KEY` environment variable after deployment. Previously saved ImageKit image URLs continue to work and are not migrated or deleted.

Admins listed in `ADMIN_EMAILS` sign in without creating MongoDB user accounts. In Render, add a secret environment variable named `ADMIN_PASSWORDS_JSON` containing a JSON object that maps every allowed admin email to its own unique password of at least 12 characters, for example:

```json
{"admin@example.com":"use-a-unique-secret-password"}
```

Do not share or commit admin passwords. Once this variable is configured, admin login uses these Render credentials; member accounts continue to be created through the registration form and stored in MongoDB. No MongoDB changes are required. Until the variable is configured, existing database-backed admin logins continue to work.