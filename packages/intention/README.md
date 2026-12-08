# @ckb-cid/intention

Shared CID Intention lock-args encoder:

`process_type_hash[32] || molecule(CidEntry { version, user_lock, payload })`

Payload bytes are opaque; Process plugins supply them.
