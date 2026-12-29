/**
 * ECDSA P-384 public keys allowed to sign official Aulite content packs.
 *
 * To rotate: append the new key and keep the old one for as long as packs it
 * signed are still in use. The matching private keys never live in this repository.
 */
export const TRUSTED_CONTENT_KEYS: readonly string[] = [
  // Aulite content key 2026-12
  `-----BEGIN PUBLIC KEY-----
MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAEx6sl4tinLJ14Qv7mJPkmk1vGnHbeO/l+
px9yyut/wLAmXoZryEP/zi2i9c3FUOmDK077eUDO1pXGiBCu5yo/bsJofK5tMxW4
7ISWKshrTEF5NhzCSlzxLwjLNMGEweaM
-----END PUBLIC KEY-----
`,
];
