# Security

Found a problem? Please report it privately with **Security > Report a vulnerability** on this repository, not in a public issue.

## How accounts are protected

- The password is sent over HTTPS to the server, checked with Knox, and not kept. The server keeps its SHA-1 hash, because Knox's own system signs requests with that hash. **Treat the hash as equal to the password**: that is why it is encrypted.
- Everything stored about a user (login, settings, phones, alerts) is encrypted with AES-256-GCM. The key, `APP_SECRET`, is kept outside the database. Usernames, sessions and phones appear in the database only as keyed hashes.
- The phone keeps a random session token, never the password. Android backups of the app are turned off.
- Sign-in is limited to 8 tries per account and 20 per address every 15 minutes.
- Someone signed in can change inverter settings that come with a fixed list of choices, at most 12 times an hour, only to a value from the inverter's own list. The server refuses battery type, output voltage and frequency, grid feed-in, typed-in values and resets, whatever the app sends. It keeps at least 3 V between the two battery transfer voltages. Each change is announced on all phones of the account.
- If Knox rejects a stored login, the server stops using it.
- Data is deleted when the user asks, and by itself after 90 days without use.

## What this cannot protect against

Whoever runs a server, or gets both its database and its `APP_SECRET`, can use the logins stored there. Only sign in to a server whose owner you trust, or run your own. Use a Knox password you don't use anywhere else.
- Your Wi-Fi password goes from the phone straight to the plug, over Bluetooth or the plug's own hotspot. It is never sent to the server, saved on the phone or written to a log. The plug makers' setup method has no encryption of its own that the app can check, so do this at home, next to the inverter.
- Only plugs on your own account can be looked up, renamed or restarted.
- Location is asked for only when someone taps "Use this phone's location". It is rounded to about 1 km before it leaves the phone and is used for the weather forecast only.
- The phone keeps a copy of the last readings and inverter settings so the app opens at once. Signing out or deleting the account clears it.
