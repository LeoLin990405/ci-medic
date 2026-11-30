# Hash chain

`payload_sha256 = sha256hex(utf8(JCS(payload)))`.

`header` is the envelope without `hash` and without `payload`.

`hash = sha256hex(utf8(prev_hash) ‖ utf8(JCS(header)))`.

The first event uses `prev_hash = sha256hex(utf8("genesis:" + goal_id))`.

Hex is lower case. JCS follows RFC 8785, restricted to safe integers and finite non-integers. `NaN`, infinities, unsafe integers, and `undefined` are rejected.

Fixed vectors live in `contracts/testing/hash-vectors.v1.json`. `payload_sha256` covers the payload; the payload bytes themselves are not the hashed header. That is the deviation from design §9.6 recorded in design D-11.
