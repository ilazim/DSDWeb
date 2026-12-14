# Device-only radio keys

`@dsdweb/keys` stores named key profiles in a separate IndexedDB database. It encrypts
each profile, including its name, with AES-256-GCM using a non-extractable key generated on
this browser. The UUID remains visible as the database record ID. This protects the stored
records from casual inspection; code running on the same origin can open the store. Clearing
site data removes the device key and the profiles.

```ts
const store = await openKeyStore(); // from @dsdweb/keys
const profile = await store.get(profileId);
await engine.start({ input, mode, keys: profile?.keys });
```

`put`, `list`, `get` and `remove` work without an account. Pass the selected profile's
keys when starting a session. Startup uses dsd-neo's key options and writes any keyring
CSVs to the worker's in-memory filesystem. To change the selection, stop and start a
session. Keys and profile records are outside the sync store and its outbox.

Save the string from `exportFile(passphrase)` to a file. `importFile(text, passphrase)`
validates and decrypts the file before writing anything, then merges by UUID, replacing
matching profiles. Exports use a fresh salt and IV, PBKDF2-SHA-256 (600,000 iterations),
and AES-256-GCM. Use a strong passphrase; there is no recovery if it is lost.
