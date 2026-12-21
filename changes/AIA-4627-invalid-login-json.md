### Fixed

- Reject malformed pasted-key and device sign-in responses within the JSON body bounds, returning a neutral HTTP 502 error without storing credentials or creating agent configuration files.
