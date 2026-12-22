### Added

- `aiand login --keep-remote` replaces a sign-in and leaves the key the old one created valid on the server.

### Fixed

- Signing in again revokes the key the old sign-in created after the new tokens arrive and before they are stored, under the profile's refresh lock, so a failed revoke keeps the old sign-in intact and a token rotated during login is the one revoked. When the old key cannot be revoked (a failed revoke, no refresh token, or no recorded issuer), a terminal asks whether to replace the sign-in anyway; no, Ctrl-C, or no terminal keeps the old sign-in and revokes the new key. A save that fails after the old key was revoked checks whether the new key was already written to the secret store before revoking it, avoiding a profile left on a revoked key. A new key that cannot be revoked is named (masked) in the error. Pasting the key that is already stored leaves it valid.
