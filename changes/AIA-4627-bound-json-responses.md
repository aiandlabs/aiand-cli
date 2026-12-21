### Fixed

- Bound successful JSON gateway responses to 8 MiB and reject truncated bodies with a neutral HTTP 502 error before caching catalogs or printing completions.
