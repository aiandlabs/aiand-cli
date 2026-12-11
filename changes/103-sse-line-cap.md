### Fixed

- A server-sent event line over 1 MiB now stops the stream however the gateway's bytes are split across network reads. Before, a line that ended in the same read that took it past the cap got through as one oversized delta. The cap no longer counts a CRLF line ending's CR, and an over-long line after `[DONE]` ends the read without discarding the answer that already arrived. (#103, thanks @willbohn)
