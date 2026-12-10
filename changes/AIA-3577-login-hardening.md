### Fixed

- Reject malformed device-code responses, prevent in-flight credential rotations from overwriting fresh sign-ins, revoke the key such a rotation left behind when a sign-in replaces it, accept a loopback http verification URL, and escape terminal controls in login JSON output (#120, thanks @fenilmodi00).
