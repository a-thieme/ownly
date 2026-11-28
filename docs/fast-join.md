# Fast-Join — Design Specification

**Status:** implemented on `dev`
**Bundle format version:** `v: 5`
**Issuer-id for ephemeral certs:** `ephemeral`

The owner sends one fast-join URL for a designated invitee. It carries the invitee’s NDN name, an owner-signed ephemeral credential, the owner’s self-signed identity certificate, and the workspace pre-shared key (PSK). The invitee imports the credential and promotes the owner’s certificate to a local trust anchor.

---

## 1. Fast-join credentials

The invitee uses the ephemeral credential to obtain a workspace member certificate. The PSK serves a different purpose: the device combines it with the workspace DSK to derive the `legacy` content key. After MLS admission, the device installs a content key for its MLS epoch (§5.5).

---

## 2. The bundle

### 2.1 Bundle wire shape

Go returns a [`fastJoinIdentity`](../ndn/app/workspace.go#L1122-L1138) containing three binary fields and one name. `toJs()` exposes them as:

| Go field | JS field | Bytes (approx) | What it is |
|---|---|---|---|
| `OwnerCert` | `owner_cert` | ~420 | Signed NDN Data packet. Owner's self-signed identity cert (`#IDCERT`). |
| `EphemeralSecret` | `ephemeral_secret` | ~150 | Signed NDN Data packet carrying the private key bytes (see §2.1.1). |
| `EphemeralCert` | `ephemeral_cert` | ~440 | Signed NDN Data packet. Ephemeral identity cert (issuer-id `ephemeral`, signed by `OwnerCert`). |
| `InviteeIdentity` | `invitee_identity` | varies | NDN name designated by the owner (for example, `/ndn/site/bob`). |

#### 2.1.1 Why the secret key is wrapped in an NDN Data packet

`EphemeralSecret` is **not** just the raw PKIX `ECPrivateKey` DER — it's a full signed NDN Data packet produced by `sig.MarshalSecret` ([`std/security/signer/marshal.go:29-54`](.../marshal.go#L29)):

```go
data, _ := spec.Spec{}.MakeData(name, &ndn.DataConfig{
    ContentType: optional.Some(ndn.ContentTypeSigningKey),
}, enc.Wire{sk}, key)
return data.Wire, nil
```

The Data packet's `Name` is `<invitee>/KEY/<ek-rand>` (the ephemeral key name), `ContentType = 0x04 = ContentTypeSigningKey`, `Content` is the raw PKIX `ECPrivateKey` DER, and it's **self-signed** by the ephemeral key itself.

Three reasons the wire must be a Data packet:

1. **Self-describing name.** Without the Data wrapper the receiver wouldn't know which key the bytes belong to — the cert (`EphemeralCert`) and the secret (`EphemeralSecret`) must agree on `<invitee>/KEY/<ek-rand>`, and that name travels in the Data's `Name` field.

2. **Key selection.** The importer decodes the private key and selects the signer whose key name matches the ephemeral certificate.

3. **Pipeline uniformity.** The keychain stores private keys in exactly this wire format (`keychain_dir.go:239` writes via `sec.PemEncode(MarshalSecret(...))`), the WASM JS shim's `KeyChainJS.InsertKey` calls the same `MarshalSecret`, and `importFastJoinIdentity` decodes with `security.DecodeFile(secret)` → `UnmarshalSecret`. Using a different wire format for fast-join would require a parallel code path.

`UnmarshalSecret` ([marshal.go:67-101](.../marshal.go#L67)) explicitly enforces the shape: it checks `ContentType == ContentTypeSigningKey`, verifies a signature is present, and only then calls the algorithm-specific decoder (`ParseEcc` for P-256). So the wire MUST be a Data packet — raw DER bytes would fail this check.

### 2.2 URL shape

The bundle is wrapped in a JSON envelope with all binary fields base64url-encoded, then base64url-encoded again, then placed in the URL fragment `#fj=...`:

```
https://ownly.work/join/<escaped-wksp>/#fj=<base64url(json-envelope)>
```

```ts
// src/services/fast-join.ts
type FastJoinBundle = {
  v: 5;
  label: string;
  wksp: string;
  psk: string; // 32-byte workspace PSK in hex
  inviteeIdentity: string;
  ownerCert: Uint8Array;
  ephemeralSecret: Uint8Array;
  ephemeralCert: Uint8Array;
};
```

[`parseFastJoinBundle`](../src/services/fast-join.ts#L66-L89) accepts version 5 only and requires a nonempty value for each field. The owner sends the bundle in the URL fragment, which the browser omits from the HTTP request.

### 2.3 The `ephemeral` issuer-id (vs `identity`)

The ephemeral cert uses a dedicated issuer-id `ephemeral`, not `identity`. This is structurally distinct from any self-signed identity cert the user may have. The LVS schema defines a dedicated macro and rule:

```
#EPHEMERAL: "KEY"/_/"ephemeral"/_
#ephemeral_cert: #user/#EPHEMERAL <= #ownerid_cert
#user_precert:  #owner/wksp/#user/#PREKEY <= #ephemeral_cert
```

The rename means:

- `localIdentityEntries` (which filters on `At(-2) == identityIssuer`) automatically excludes ephemeral certs. The keychain UI shows only the user's real identities, never starter keys.
- Peer-index cleanup can audit "all ephemeral certs under `/<invitee>/KEY/_/ephemeral/_`" without false positives against self-signed identity certs. This eliminates the stale-cert ambiguity the previous design had.
- The two LVS rules `#ownerid_cert` and `#ephemeral_cert` are disjoint by namespace.

[`makeOwnerSignedIdentityCert`](../ndn/app/identity_keys.go#L233-L252) sets the `ephemeral` issuer ID. [`importFastJoinIdentity`](../ndn/app/identity_keys.go#L391-L418) checks it and verifies the signature with the bundled owner certificate.

---

## 3. The trust model

### 3.1 LVS rules used by fast-join

From [ndn/app/schema.trust](ndn/app/schema.trust) (compiled to [ndn/app/schema.tlv](ndn/app/schema.tlv) via python-ndn, see [ownly-trust-schema-build](../.claude/projects/-Users-tianyuan-Documents-Work-ownly/memory/ownly-trust-schema-build.md)):

```
#KEY:       "KEY"/_/_/_
#TC:        "KEY"/_/"NDNCERT"/_
#ANCHOR:    "KEY"/_/"self"/_
#PREKEY:    "KEY"/_/"pre"/_
#IDCERT:    "KEY"/_/"identity"/_
#EPHEMERAL: "KEY"/_/"ephemeral"/_       # NEW
#ANSI:      "KEY"/_/"anchor"/_
#owner:     "ndn"/owner10 | ... 6-deep
#user:      "ndn"/user10 | ... 6-deep

# Trust anchors
#testbed_root_cert:  /"ndn"/#KEY
#testbed_owner_cert: #owner/#TC <= #testbed_site_cert | #testbed_root_cert
#testbed_user_cert:  #user/#TC  <= #testbed_site_cert | #testbed_root_cert

# Owner identity, user identity, and fast-join ephemeral identity
#ownerid_cert:    #owner/#IDCERT
#userid_cert:     #user/#IDCERT                       # NEW: legacy self-signed user identity
#ephemeral_cert:  #user/#EPHEMERAL <= #ownerid_cert   # NEW: fast-join starter

# Workspace anchor (created by owner at workspace setup)
#wksp_anchor:    #owner/wksp/#ANCHOR

# Mutual authentication
#wksp_cl:        #owner/wksp/#CL          <= #wksp_anchor
#wksp_precert:   #owner/wksp/#PREKEY      <= #ownerid_cert
# Precert may be signed by EITHER the user's own self-signed identity cert
# (legacy path: user already has a long-term #IDCERT) OR an ephemeral cert
# (fast-join path: user has a starter #EPHEMERAL signed by owner's ownerid_cert).
# LVS pattern variables (#user) are shared between data and cert names during
# validation, so the signer must be for the SAME <user> as the precert itself.
#user_precert:   #owner/wksp/#user/#PREKEY <= #userid_cert | #ephemeral_cert

# Final certificates
#owner_cert:     #owner/wksp/"32=owner"/#ANSI <= #wksp_anchor
#user_cert:      #owner/wksp/#user/#ANSI      <= #wksp_anchor

# Boot group
#boot_data:      #owner/wksp/"32=boot"/"32=owner"/_/_ <= #owner_cert
#boot_data:      #owner/wksp/"32=boot"/#user/_/_      <= #user_precert | #user_cert
```

### 3.2 Cert name shapes (with concrete examples)

All examples below use Alice (owner at `/ndn/site/alice`) and Bob (invitee at `/ndn/site/bob`), workspace `/ndn/site/alice/MarketingTeam`.

| Cert | Name | Issuer-id | Signer | Rule satisfied |
|---|---|---|---|---|
| Alice's identity cert | `/ndn/site/alice/KEY/<alice-kid>/identity/<v>` | `identity` | Alice (self) | `#ownerid_cert` |
| Bob's identity cert (legacy) | `/ndn/site/bob/KEY/<bob-kid>/identity/<v>` | `identity` | Bob (self) | `#userid_cert` |
| Alice's pre-anchor | `/<wksp>/KEY/<root-kid>/pre/<v>` | `pre` | Alice's identity | `#wksp_precert` |
| Workspace anchor | `/<wksp>/KEY/<root-kid>/self/<v>` | `self` | Anchor key (self) | `#wksp_anchor` |
| Alice's owner cert | `/<wksp>/"32=owner"/KEY/<owner-kid>/anchor/<v>` | `anchor` | Workspace anchor | `#owner_cert` |
| Bob's ephemeral cert (fast-join only) | `/<user>/KEY/<ek-rand>/ephemeral/<v>` | `ephemeral` | Alice's identity | `#ephemeral_cert` |
| Bob's precert | `/<wksp>/<user>/KEY/<user-kid>/pre/<v>` | `pre` | Bob's `#IDCERT` (legacy) OR Bob's ephemeral key (fast-join) | `#user_precert` |
| Bob's final cert | `/<wksp>/<user>/KEY/<user-kid>/anchor/<v>` | `anchor` | Workspace anchor | `#user_cert` |

### 3.3 Trust chain after a fast-join (Bob's keychain view)

`TrustConfig` is **multi-rooted** — every self-signed cert Bob knows about becomes a trust anchor via `PromoteAnchor`. After a fast-join, Bob's keychain has all of the following as **independent trust roots** (any one of them can start a chain):

```
Bob's trust roots (set by trust_config.go + promoted by PromoteAnchor at every GetWorkspace):
├── testbed_root_cert (built-in, always present from app.go:124)
├── Bob's own #IDCERT (self-signed, promoted via promoteIdentityAnchors)
├── Alice's ownerid_cert (self-signed, PROMOTED via importFastJoinIdentity line 401)
├── (any other self-signed certs Bob happens to have)
```

Alice's identity cert being promoted as a trust root is what makes fast-join work without requiring Alice to be testbed-chained to Bob — **but the testbed chain remains valid as a parallel path**. Validation succeeds if **any** root leads to a valid signed chain.

The full chain of certs in Bob's keychain after fast-join, drawn as signing relations:

```
                                        ┌──────────────────────────────────────┐
                                        │ Bob's trust roots (independent)      │
                                        │ • testbed_root_cert                  │
                                        │ • Bob's #IDCERT (always promoted)    │
                                        │ • Alice's #IDCERT (PROMOTED in step │
                                        │   7.7.2 — fast-join adds this)       │
                                        └──────────────────────────────────────┘
                                                          │
                ┌─────────────────────────────────────────┼─────────────────────────────────────┐
                │                                         │                                     │
                ▼                                         ▼                                     ▼
  testbed chain                       Bob's own-id chain (legacy)         Alice's ownerid chain (fast-join)
       │                                       │                                     │
       ▼                                       │                                     │
  Alice's testbed_owner_cert                  │                                     │
  /ndn/site/alice/KEY/<alice-tb-kid>          │                                     │
  /NDNCERT/<alice-tb-v>                       │                                     │
  (NDNCERT-issued)                            │                                     │
       │ (signed by testbed root)             │                                     │
       ▼                                       │                                     │
  Alice's ownerid_cert                        │                                     │
  /ndn/site/alice/KEY/<alice-kid>             │                                     │
  /identity/<alice-v>                          │                                     │
       │ (self-signed, but matches              │                                     │
       │  #ownerid_cert rule — also a root)      │                                     │
       │                                       │                                     │
       ├─────── (fast-join adds) ──────────────┼─────────────────┐                   │
       │                                       │                 │                   │
       ├──► ephemeral_cert ────────────────────┼──► user_precert │ ──► user_cert     │
       │    (Bob's starter, owner-signed,        │  (signed by     │  (anchor-signed,  │
       │     only present after fast-join)       │   ephemeral key,│   180d)           │
       │                                         │   no cross-schema)               │
       │                                         │                 │                   │
       │                                       Bob's #IDCERT ─────┘                   │
       │                                       (legacy precert                     │
       │                                        signer, no                           │
       │                                        ephemeral needed)                    │
       │                                                                     │
       └──► pre-anchor ──► anchor ──┬──► owner_cert (Alice's, anchor-signed)         │
            (identity-signed)        │                                              │
                (root signer)        │                                              │
                                     └──► user_cert (Bob's, anchor-signed, 180d)    │
                                          (KeyLocator = anchor cert)                │
                                                                                    │
                                     cert-list at /<root-key>/32=auth/<v>           │
                                     (CL rule, anchor-signed)                       │
```

The `#user_precert` rule accepts EITHER signer:

```
#user_precert: #owner/wksp/#user/#PREKEY <= #userid_cert | #ephemeral_cert
```

The `<user>` LVS variable is shared between the data name and cert name during validation (see `lvs.go:215` — `s.Match(key, pktCtx)` reuses the data's context). So the signer cert must be for the same `<user>` as the precert itself.

Four important observations:

1. **The same Alice's `ownerid_cert` appears as both a child of `testbed_owner_cert` AND as an independent trust root.** The schema `#testbed_owner_cert: #owner/#TC <= #testbed_site_cert | #testbed_root_cert` describes the testbed chain; `#ownerid_cert: #owner/#IDCERT` is a separate rule with no signer constraint (the cert is self-signed and is a root). Promotion via `PromoteAnchor` makes the second path available without the first.

2. **`signPreCert` is the SAME function for both paths** ([workspace.go:1017-1067](ndn/app/workspace.go#L1017)). It accepts whatever signer is passed in and signs the precert with it. The only difference is which signer is selected:
   - **Legacy path**: the normal local identity signer is used.
   - **Fast-join path**: `import_fast_join_identity` imports the owner-signed EK cert, then Go asks the trust schema for a signer under `/<wksp>/32=KD/32=fast/<user>`, which resolves to the ephemeral signer.
   The schema rule `#user_precert <= #userid_cert | #ephemeral_cert` validates either signer against the same precert name pattern.

3. **`signPreCert` optionally attaches a `CrossSchema` to the precert** ([workspace.go:1053](ndn/app/workspace.go#L1053)). In the **legacy** path, a cross-schema invitation wire (published by `sign_and_pub_invitation`) is attached — this was historically what made the precert validate against cross-namespace signatures. In the **fast-join** path, `invitation` is nil and the precert has no `CrossSchema` field; the schema rule `#user_precert <= #userid_cert | #ephemeral_cert` validates via the regular trust path using the LVS context binding between the data name and cert name (see `lvs.go:215` — `s.Match(key, pktCtx)` reuses the data's context variables).

4. **The `pre-anchor` is signed by the owner's identity cert** (not the anchor). The anchor is then **self-signed**. This means the chain from the workspace anchor back to a root goes anchor → pre-anchor → ownerid_cert (a root), NOT anchor → ownerid_cert directly. The `#wksp_precert: #owner/wksp/#PREKEY <= #ownerid_cert` rule exists to validate this.

### 3.4 Cert name vs signer — three roles to keep straight

Three distinct things can sign a cert/data packet, and the validator distinguishes them by `At(-2)` of the **KeyLocator** in the signature info:

- **Self-signed**: KeyLocator points at the cert itself (or a no-version sibling). Used for `pre-anchor` (KeyLocator = `ownerid_cert`), `anchor` (KeyLocator = anchor-self), `identity` certs (KeyLocator = identity-self).
- **Owner-signed**: KeyLocator points at an `ownerid_cert`. Used for `ephemeral_cert` (Bob's starter) and `pre-anchor` (Alice's anchor key).
- **Anchor-signed**: KeyLocator points at a `wksp_anchor` cert. Used for `owner_cert` and `user_cert` (final 180-day certs).

### 3.5 How `TrustConfig.Validate` uses the multi-rooted set

The validator ([`std/security/trust_config.go:146-392`](.../trust_config.go#L146)) walks up the signing chain from the leaf cert toward any of the registered roots. The schema check (`schema.Check`) decides whether a given (packet, cert) pair is allowed at each step. The validator succeeds if **any** root is reachable — it does not require a single canonical chain.

This is why fast-join works without Alice having a testbed chain to Bob: even if Bob has never seen Alice's testbed cert, the local promotion of her `ownerid_cert` as a root gives the validator an alternative path. The two paths are not in conflict; the schema rules are designed so that either chain satisfies the same downstream rules.

---

## 4. Owner-side issuance

### 4.1 Trigger

[`WorkspaceInviteManager.tryFastInvite(invitee, router)`](../src/services/workspace-invite.ts#L1394-L1411) runs when the owner generates an invitation.

### 4.2 The two-phase issuance

**Phase A — JS-side cleanup:**
1. Assert caller is workspace owner (`wsmeta.owner`).
2. `bootstrapOwnerMls()` — no-op if MLS group exists; creates one if needed so the master device has a real epoch to invite against.
3. Reject duplicates: throw if `inviteeProfiles` already contains the invitee name.

Go replaces any earlier fast-join certificate for this invitee in the boot group’s fast-join certificate index.

**Phase B — Go-side bundle construction** ([`make_fast_join_invitation`](../ndn/app/workspace.go#L977-L1008)):

```go
fast, err := a.makeFastJoinIdentity(wkspName, invitee, identitySigner) // (1)
a.publishPendingBootFastJoinCerts()                                  // (2)
a.ExecWithConnectivity(func() {
    a.NotifyRepoJoin(client, bootGroup, dataPrefix, false)           // (3)
})
return fast.toJs(), nil                                              // (4)
```

Step (1) [`makeFastJoinIdentity`](../ndn/app/workspace.go#L1159-L1208) generates the ephemeral key, signs its certificate with the owner’s identity key, and records it for the boot group. It sets `InviteeIdentity` to `invitee.String()`.

Step (2) `publishPendingBootFastJoinCerts` publishes pending fast-join certificates to the boot group.

Step (3) `NotifyRepoJoin` publishes a fresh `SecurityConfigObject` (LVS schema + anchors) and tells the repo to `SyncJoin` the boot group. The repo joins in passive mode and starts mirroring.

Step (4) returns the three credential packets and `invitee_identity` to JS (§2.1).

### 4.3 URL construction (TypeScript)

[`getFastJoinLink`](../src/services/workspace-invite.ts#L1476-L1504) combines the invitation with workspace metadata:

```ts
const fastJoin = serializeFastJoinBundle({
    v: 5, label, wksp, psk, inviteeIdentity: invitation.invitee_identity,
    ownerCert, ephemeralSecret, ephemeralCert,
});
const inviteHref = router.resolve({
    name: 'join', params: { space },
    hash: `#fj=${fastJoin}`,
}).href;
return `${window.location.origin}${inviteHref}`;
```

`InvitePeopleModal.vue:486-489` copies all generated links to the clipboard as `email: url` lines.

---

## 5. Invitee-side import

### 5.1 Modal detection and form

`JoinWorkspaceModal.vue` opens on `/join/:space/`. The watcher at [JoinWorkspaceModal.vue:96-110](src/components/home/JoinWorkspaceModal.vue#L96) detects a fast-join link:

```ts
const fast = route.query.fj ?? new URLSearchParams(route.hash.slice(1)).get('fj');
if (typeof fast === 'string' && fast) {
    const bundle = parseFastJoinBundle(fast);
    fastJoin.value = bundle;
    opts.value.name = bundle.wksp;
    opts.value.label = bundle.label;
    opts.value.psk = bundle.psk;
}
```

The modal displays `inviteeIdentity` under **Joining as** and lets the invitee edit the dashboard label. When login is required, [the landing page](../src/components/landing/LandingLogin.vue) checks that the identity predicted from the email address or DNS domain matches `inviteeIdentity` before starting the challenge. It also checks an existing local identity before finishing login.

### 5.2 Importing the invitation credentials

[`import_fast_join_identity(ephemeralSecret, ephemeralCert, ownerCert)`](../ndn/app/identity_keys.go#L361-L460) processes the three credential packets:

1. **Parse and validate the owner cert.** Read as NDN Data, check `ContentType == ContentTypeKey`, check not expired, check **self-signed** (`sig.ValidateData(data, sigCov, data)`).

2. **Insert owner cert into keychain** if not already present, then **`PromoteAnchor`** — this is the load-bearing step. `a.trust.PromoteAnchor(ownerCertData, enc.Wire{ownerCertWire})` adds Alice's identity cert to the multi-rooted trust set (see §3.3).

3. **Decode the ephemeral private key** via `security.DecodeFile(secret)`. The wire is a self-signed NDN Data packet (see §2.1.1) with `ContentType = ContentTypeSigningKey`; `DecodeFile` calls `UnmarshalSecret` internally and returns `[]ndn.Signer`. Find the one whose `KeyName()` matches the ephemeral cert's key name.

4. **Validate the ephemeral cert:**
   - `ContentType == ContentTypeKey` ✓
   - Not expired ✓
   - `At(-2) == ephemeralIssuer` ✓ (the dedicated issuer-id, see §2.3)
   - The KeyLocator matches the owner certificate name, with or without its version.
   - Cryptographically verify: `sig.ValidateData(certData, sigCov, ownerCertData)` ✓
   - The importer derives the invitee identity from the certificate key name.

5. **Insert key + cert** into keychain (skip key insert if identity+key already exists).
Return an `identityEntry{Identity, KeyName, CertName, HasPrivate: true, Source: "local"}`. The TS caller does not pass the cert name back as a hint; signer selection is schema-assisted on the Go side.

### 5.3 `Workspace.join` and the rest of the bootstrap

[`Workspace.join(label, name, false, pskBuf, null)`](../src/services/workspace.ts#L679-L727) checks the 32-byte PSK, calls `join_workspace(name, false, null)`, and saves the workspace metadata. Opening the workspace then calls `get_workspace`.

`GetWorkspace` ([workspace.go:233-389](ndn/app/workspace.go#L233)):

1. `getIdentitySignerForWorkspace(wkspName)` first tries `trust.Suggest(/<wksp>/32=KD/32=fast/<candidate-user>)`; for a fast-join invitee this resolves Bob's ephemeral signer from the imported owner-signed EK cert. If no fast-join signer exists, it falls back to the normal local identity signer.
2. `trust.Suggest` looks up local signers for `/<wksp>/32=KD` and `/<wksp>/32=RD`, and for `/<wksp>/32=PD` if a participant needs a precert.
3. **Participant branch** (Bob is not owner):
   - Look up local invitation under `/<wksp>/32=boot/32=INVITE/<idName>` (may be nil for fast-join participants; legacy participants have one published via `sign_and_pub_invitation`).
   - `signPreCert(wkspName, identitySigner=bobEphemeralSigner, invitation)` builds Bob's workspace key, signs a precert under `/<wksp>/<user>/KEY/<kid>/pre/<v>` with `IssuerId: "pre"`, NotAfter=14d. The `invitation` wire is attached as the cert's `CrossSchema` field if present (legacy only); fast-join passes nil and the precert has no `CrossSchema` field.
4. `StartBootSyncParticipant` publishes a `BootJoin` containing the full name of the precert and, when available, the participant’s own identity certificate.

### 5.4 Boot-sync final cert issuance

The owner's `ownerSub` ([boot_sync.go:324-487](ndn/app/boot_sync.go#L324)) processes the precert:

- Schema-validates the precert via `client.ValidateExt`. The `#user_precert <= #userid_cert | #ephemeral_cert` rule succeeds because:
   - In the **fast-join** case, Bob’s ephemeral key signed the precert. Alice already recorded the ephemeral certificate when issuing the invitation.
  - In the **legacy** case, the precert is signed by Bob's own self-signed `#IDCERT` (`#userid_cert` rule), which is a self-signed root in Alice's keychain.
  - Both cases satisfy the alternation. The `<user>` LVS context variable ensures the signer cert is for the same `<user>` as the precert.
- Calls `SignFinalCert(preWire, rootSigner)` ([boot_sync.go:563-578](ndn/app/boot_sync.go#L563)):

  ```go
  return security.SignCert(security.SignCertArgs{
      Data:      certData,              // = Bob's user-key Data packet (the precert content)
      Signer:    rootCtxSigner,         // = workspace anchor with KeyLocator = anchor cert
      IssuerId:  enc.NewGenericComponent("anchor"),
      NotBefore: time.Now().Add(-time.Hour),
      NotAfter:  time.Now().AddDate(0, 0, 180),
  })
  ```

  Result: Bob's user-key Data packet re-signed with the workspace anchor, issuer-id `anchor`, 180-day validity. The resulting cert name is `/<wksp>/<user>/KEY/<kid>/anchor/<v>`, satisfying `#user_cert <= #wksp_anchor`.

- The owner inserts the final cert into their local keychain, stores it in the local packet store, and publishes it back to the boot-sync SVS group.
- Bob's `participantSub` receives the published final cert, validates it, and inserts it into Bob's keychain.

### 5.5 DSK round-trip and MLS join

Once Bob has the final cert:

- [DSK exchange](../src/services/workspace.ts#L737-L769): Bob publishes his X25519 public key in a request to the root SVS group. A member with the DSK publishes a [signed response](../ndn/app/encrypt.go#L57-L117) under `/<wksp>/root/32=DSK/<requester-public-key>/<version>`. Bob fetches the response, decrypts the DSK, saves it and acknowledges receipt. `set_encrypt_keys(psk, dsk)` installs the `legacy` content key derived with HKDF-SHA256 from the concatenated PSK and DSK.
- MLS key package ref published to SVS. Alice's master device calls `OpenMlsLiteGroup.addMembers([bobKp])`. Bob receives the Welcome, joins the MLS group. Epoch advances.

Bob's workspace is now active.

---

## 6. URL, modal, and frontend flow

- **Trigger:** [JoinWorkspaceModal.vue](src/components/home/JoinWorkspaceModal.vue) opens from `/join/:space/`.
- **Detection:** parses `#fj=...` or `?fj=...` (the former is the canonical form; the latter is a fallback for chat clients that strip fragments).
- **Form:** the dashboard label is editable; **Joining as** displays the designated identity. If the device lacks a local identity key, the modal offers to generate one before importing the credentials. It then decodes the hex PSK and calls `Workspace.join(label, name, false, pskBuf, null)`.
- **Result:** navigates to `/<wksp>/` and shows the workspace dashboard.

The bundle URL is single-use in spirit (each issuance creates a fresh ephemeral cert) but is not replay-protected — see §8.

---

## 7. Worked example

### 7.1 Cast and starting state

- **Alice** owns `/ndn/site/alice`. Her self-signed identity cert is `/ndn/site/alice/KEY/<alice-kid>/identity/<alice-v>`.
- **Bob** is at `/ndn/site/bob`. He's never been in this workspace.
- **Workspace:** `/ndn/site/alice/MarketingTeam`.
- Workspace has PSK `<psk>`, DSK `<dsk>`, MLS group epoch 1 with Alice as sole member.
- Boot-sync SVS `/<wksp>/32=boot/32=svs/32=v=3` running, owner publisher `32=owner`. Repo at `/ndnd/ucla/repo3` is mirroring.

Bob's keychain (T=0): testbed root cert, Bob's NDNCERT testbed cert, Bob's self-signed identity cert. No workspace keys.

### 7.2 T = 0: Alice invites Bob

Alice selects `/ndn/site/bob` in the invite modal and generates the invitation. `tryFastInvite` checks ownership, initializes MLS if needed, checks for a duplicate invitee, and requests credentials for Bob.

### 7.3 T ≈ 5 ms: Go-side bundle generation

`make_fast_join_invitation("/ndn/site/bob")` runs on Alice’s workspace API:

```go
// makeFastJoinIdentity:
keyName      := security.MakeKeyName(/ndn/site/bob)
              = /ndn/site/bob/KEY/8b3f9c2e1a0d4756  (8 random bytes)
ephemeralSigner := sig.KeygenEcc(keyName, P-256)
ownerCertName := /ndn/site/alice/KEY/<alice-kid>/identity/<alice-v>
ownerCertWire := (read from local store, ~420 bytes)
ephemeralCert := makeOwnerSignedIdentityCert(ephemeralSigner, aliceSigner, ownerCertName)
                = signed Data packet, IssuerId="ephemeral", NotAfter=+14d, signed by Alice
                → /ndn/site/bob/KEY/8b3f9c2e1a0d4756/ephemeral/<bob-ek-v>
secretWire    := sig.MarshalSecret(ephemeralSigner)
                = self-signed Data packet, Name=/ndn/site/bob/KEY/8b3f9c2e1a0d4756,
                  ContentType=ContentTypeSigningKey, content=PKIX ECPrivateKey DER
bootGroup     := /<wksp>/32=boot
// forgetFastJoinCertForGroup removes older invitation certs for Bob in this group.
// rememberFastJoinCert records the new cert.
publishPendingBootFastJoinCerts publishes the pending cert to the boot group.

NotifyRepoJoin:
  → notify the repo to mirror the boot group

Invitation returned to JS:
  { owner_cert: ownerCertWire, ephemeral_secret: secretWire,
    ephemeral_cert: ephemeralCertWire, invitee_identity: "/ndn/site/bob" }
```

### 7.4 T ≈ 20 ms: URL construction

```ts
const bundle = serializeFastJoinBundle({
    v: 5, label, wksp, psk, inviteeIdentity: '/ndn/site/bob',
    ownerCert, ephemeralSecret, ephemeralCert,
});
const url = `${origin}/join/${escapeUrlName(wksp)}/#fj=${bundle}`;
```

Alice sends the URL to Bob over an authenticated, confidential channel.

### 7.5 T = days later: Bob clicks the URL

The modal parses `#fj=`, takes the workspace name, label and PSK from the bundle, and shows **Joining as `/ndn/site/bob`**.

### 7.6 T ≈ +50 ms: Bob clicks Join

```ts
await ndn.api.import_fast_join_identity(
    bundle.ephemeralSecret, bundle.ephemeralCert, bundle.ownerCert,
);

const pskBuf = utils.fromHex(bundle.psk);
await Workspace.join(label, bundle.wksp, false, pskBuf, null);
```

### 7.7 T ≈ +80 ms: Go-side import

`importFastJoinIdentity` processes the credentials (§5.2):

1. Parse owner cert Data packet. `ContentType == ContentTypeKey` ✓. `!CertIsExpired` ✓. `sig.ValidateData(data, sigCov, data)` (self-signed) ✓.
2. `keychain.InsertCert(ownerCertWire)`. **`trust.PromoteAnchor(ownerCertData, enc.Wire{ownerCertWire})`** — Alice's identity cert is added to Bob's multi-rooted trust set (alongside the testbed root and Bob's own identity cert).
3. `security.DecodeFile(secret)` returns `[bobEphemeralSigner]`. Match KeyName against ephemeral cert's key name.
4. Check the ephemeral certificate’s type, expiry and issuer, match the KeyLocator to Alice’s certificate name with or without its version, and verify the signature.
5. `keychain.InsertKey(bobEphemeralSigner)`. `keychain.InsertCert(certWire)`.

Returns `entry`.

Bob's keychain now has: testbed root, Bob's NDNCERT cert, Bob's identity cert, **Alice's identity cert** (promoted), and **Bob's ephemeral key + cert**. No invitation wire is stored (fast-join doesn't carry one).

### 7.8 T ≈ +200 ms: Bob publishes precert

`GetWorkspace(name, ignore)`:

1. `getIdentitySignerForWorkspace(/<wksp>)` probes `/<wksp>/32=KD/32=fast/<candidate-user>` through LVS and returns `bobEphemeralSigner`.
2. `trust.Suggest` selects local workspace signers as in §5.3.
3. Participant branch. `client.Store().Get(/<wksp>/32=boot/32=INVITE/ndn/site/bob, true)` returns nil (fast-join path doesn't store an invitation wire). `signPreCert` is called with `invitation=nil`, producing a precert with no `CrossSchema` field. The precert validates against the regular schema rule.
4. `signPreCert(wkspName, bobEphemeralSigner, invitation)`:
   - `userName := /<wksp>/ndn/site/bob`
   - `userKeyName := /<wksp>/ndn/site/bob/KEY/<user-kid>`
   - `userSigner := KeygenEcc(userKeyName, P-256)`
   - `identityCertName := /.../8b3f9c2e1a0d4756/ephemeral/<v>` (the ephemeral cert)
   - `identityCtxSigner := WithKeyLocator(bobEphemeralSigner, identityCertName)`
   - `preCertWire := SignCert` with Signer=identityCtxSigner, IssuerId="pre", NotAfter=+14d, CrossSchema=nil (no cross-schema in fast-join path)
   - Result: `/<wksp>/ndn/site/bob/KEY/<user-kid>/pre/<pre-v>`
   - `keychain.InsertKey(userSigner); keychain.InsertCert(preCertWire.Join())`
5. Bob publishes `BootJoin` with his precert’s full name and his local identity certificate.

### 7.9 T ≈ +500 ms: Alice signs the final cert

Alice’s `ownerSub` receives Bob’s `BootJoin`:

- Alice fetches the precert by its full name and validates its signature against Bob’s ephemeral certificate, which she issued in §7.3.
- `SignFinalCert(preWire, rootSigner)`:
  - `Data = certData` (Bob's user-key Data packet)
  - `Signer = rootCtxSigner` (workspace anchor with KeyLocator = anchor cert)
  - `IssuerId = "anchor"`
  - `NotAfter = now + 180d`
  - Result: `/<wksp>/ndn/site/bob/KEY/<user-kid>/anchor/<final-v>` — satisfies `#user_cert <= #wksp_anchor`.
- Alice inserts the final cert locally, stores it, publishes it back to boot-sync SVS.

### 7.10 T ≈ +550 ms: Bob receives final cert

Bob's `participantSub` receives the published final cert and `keychain.InsertCert(finalCertWire)`.

### 7.11 T ≈ +800 ms: DSK round-trip

Bob's `findDskRoutine`:

- Generates X25519 ephemeral keypair.
- Publishes `DSKRequest` to the root SVS group and fetches the response under `/<wksp>/root/32=DSK/<Bob-public-key>`.
- The responder derives an AES key using X25519 and HKDF-SHA256 and encrypts the 32-byte DSK block by block. Bob derives the same key, decrypts the DSK and acknowledges receipt.
- Workspace setup calls `api.set_encrypt_keys(pskBuf, dsk)`. Workspace publications use AES-GCM with the active session key.

### 7.12 T ≈ +1.5 s: MLS join

- `requestMlsJoin`: publishes Bob's MLS key package ref to SVS.
- Alice's master device calls `OpenMlsLiteGroup.addMembers([bobKp])`. Bob receives the Welcome, joins the MLS group. Epoch advances 1 → 2.

### 7.13 T ≈ +5 s: Bob sends "Hi Alice!"

`WorkspaceChat.sendMessage` adds the message to a Y.Array. The Yjs binary update is bundled, encrypted with the epoch-2 MLS exporter secret (`ownly/svs/aead`, 32 bytes), wrapped in `AeadBlock{TLV 0xC6}`, published to SVS. Alice's SVS subscriber decrypts and applies the Yjs update. Alice sees "Hi Alice!".

### 7.14 Final keychain contents

**Bob:**
```
identity/   /ndn/site/bob/KEY/<bob-kid>/identity/<bob-id-v>             (existing, self-signed)
identity/   /ndn/site/alice/KEY/<alice-kid>/identity/<alice-v>           (PROMOTED anchor)
ephemeral/  /ndn/site/bob/KEY/8b3f9c2e1a0d4756/ephemeral/<bob-ek-v>      (new, owner-signed)
pre/        /<wksp>/ndn/site/bob/KEY/<user-kid>/pre/<pre-v>             (new, ephemeral-signed)
anchor/     /<wksp>/ndn/site/bob/KEY/<user-kid>/anchor/<final-v>         (new, anchor-signed, 180d)
key/        /<wksp>/ndn/site/bob/KEY/<user-kid>                          (new, workspace user key)

```

**Alice (post-exchange):**
```
identity/   /ndn/site/alice/KEY/<alice-kid>/identity/<alice-v>           (unchanged)
identity/   /ndn/site/bob/KEY/8b3f9c2e1a0d4756/ephemeral/<bob-ek-v>      (peer, from boot-sync)
pre/        /<wksp>/ndn/site/bob/KEY/<user-kid>/pre/<pre-v>             (peer precert)
anchor/     /<wksp>/ndn/site/bob/KEY/<user-kid>/anchor/<final-v>         (peer final cert, signed by Alice)
```

Bob appears in Alice's dashboard. Alice can remove him via the standard member-removal flow, which calls `deletePeerIdentityEntries(bob)` to clean up his peer index entry.

### 7.15 Re-visit on a fresh device (T = a week later)

On a fresh device, Bob imports the same ephemeral key and certificate from the URL. `Workspace.join` assigns the device a fresh `deviceId`; MLS admission is per device.

---

## 8. Security properties

### 8.1 Trust chain

`TrustConfig` is multi-rooted (see §3.3). After fast-join, Bob's trust roots include:

- The built-in testbed root.
- Bob's own self-signed identity cert.
- **Alice's self-signed identity cert** (promoted via `PromoteAnchor` in `importFastJoinIdentity`, see §5.2 step 2).
- Any other self-signed certs in Bob's keychain.

The promotion of Alice's `ownerid_cert` is the load-bearing piece of fast-join: it provides an alternative trust path that doesn't require Alice to be testbed-chained to Bob. **The testbed chain (testbed_root → testbed_owner_cert → ownerid_cert) remains valid as a parallel anchor** — the schema and validator don't care which root leads to a valid chain.

### 8.2 Threat model

| Threat | Mitigation |
|---|---|
| Forged bundle (attacker creates a fake bundle pointing at a workspace they don't own) | The owner cert in the bundle is self-signed; the invitee promotes it as a trust anchor. **Gap:** no check against previously-known owner cert for the same key name. See §9.1. |
| MITM during URL sharing | TLS provides transport security. The bundle itself is not encrypted (intentional, the PSK must be readable). |
| Replayed bundle | A second import uses the same invitation key and certificate. The bundle has no one-time-use marker. |
| Stale bundle (> 14 days old) | `import_fast_join_identity` checks `CertIsExpired` and refuses. |
| Bundle modified in transit (attacker swaps the owner cert) | The ephemeral cert's signature is verified against the owner cert on the invitee side. If the owner cert is swapped, the signature check fails. |
| Owner loses control of their identity cert (key compromise) | Out of scope — same as for any PKI. The owner can re-issue trust anchors via the standard cert rotation flow. |

### 8.3 What fast-join does NOT protect

- **Content keys.** A holder of the PSK and DSK can derive the `legacy` key. An MLS-encrypted publication requires the key for the epoch named in the publication.
- **Invitation credentials.** The link contains the private key for the designated ephemeral identity.
- **Repudiation.** Once the invitee joins, they have the same access as any other member. No time-limited access.

---

## 9. Open issues

### 9.1 Trust-on-first-use for the owner cert

`import_fast_joinIdentity` accepts any valid self-signed owner cert and promotes it as a trust anchor (adding it to the multi-rooted set described in §3.3). There's no check against a previously-known owner cert for the same key name (e.g. one the invitee has already imported from a prior workspace the same owner runs). A malicious party could:

1. Send a bundle to invitee A claiming to be `alice`.
2. Send a different bundle to invitee B claiming to be `alice`, but with a different ephemeral key.
3. Both A and B now have different `alice` trust anchors in their respective trust sets.

Each invitee's `TrustConfig` will validate packets signed by either root, but a packet claiming to come from `alice` signed by the wrong root will fail validation against the schema's `#ownerid_cert` rule (which constrains on the full cert name). The vulnerability is at the cross-invitee boundary: A and B don't have a way to verify they're talking to the same `alice`.

Proper fix: compare the incoming owner cert against `peerIdentityEntries` (and refuse if there's a key-name collision with a different cert content).

### 9.2 Bundle replay

The invitation credential is generated at issuance. Opening the same link on another device imports the same credential; the URL does not record prior use.

### 9.3 PSK leakage

The base64url envelope contains the PSK in hex. Anyone with the link can read it. The DSK is obtained separately (§5.5).

### 9.4 Cross-schema validity — RESOLVED in v: 4

Fast-join bundles no longer carry a cross-schema invitation wire. The ephemeral cert chains to a trust anchor (the owner's promoted `ownerid_cert`) via the regular schema rule `#user_precert <= #userid_cert | #ephemeral_cert`, eliminating the need for a fallback cross-schema.

The v5 parser rejects older fast-join bundles. The separate legacy invitation flow uses a cross-schema invitation.

The 14-day ephemeral cert validity itself remains a concern (a slow invitee would find their ephemeral cert expired on first use). The mitigation is the same as before: invitee should accept the bundle within 14 days. Owner can issue a fresh fast-join bundle if the original expires.

### 9.5 No bundle signature

The owner’s signature covers the ephemeral certificate. The JSON envelope, including its `inviteeIdentity`, `wksp`, and `psk` fields, has no bundle-level signature.

### 9.6 No owner cert expiry vs latest version check

`import_fast_join_identity` checks `CertIsExpired` but doesn't check that the owner cert is the latest version. A revoked cert would still be accepted if not explicitly revoked in the keychain. Trust-schema doesn't have CRLs; the only mitigation is the in-band peer index.

### 9.7 The `ephemeral` issuer-id rename

The ephemeral certificate uses the `ephemeral` issuer ID (§2.3). Implementation:

- [ndn/app/identity_keys.go:22](ndn/app/identity_keys.go#L22) — `var ephemeralIssuer = enc.NewGenericComponent("ephemeral")`.
- [ndn/app/identity_keys.go:270](ndn/app/identity_keys.go#L270) — `makeOwnerSignedIdentityCert` uses `ephemeralIssuer`.
- [ndn/app/identity_keys.go:424](ndn/app/identity_keys.go#L424) — `importFastJoinIdentity` checks `At(-2) == ephemeralIssuer`.
- [`importBootJoinIdentityCert`](../ndn/app/identity_keys.go#L859-L878) handles both `identity` and `ephemeral` issuers.
- [ndn/app/schema.trust:18-19](ndn/app/schema.trust#L18) — `#EPHEMERAL` macro.
- [ndn/app/schema.trust:57,67](ndn/app/schema.trust#L57) — `#ephemeral_cert` and `#user_precert` rules.

**Build impact:** `schema.tlv` must be recompiled from `schema.trust` using the python-ndn `lvs` compiler. See [ownly-trust-schema-build](../.claude/projects/-Users-tianyuan-Documents-Work-ownly/memory/ownly-trust-schema-build.md) for the build procedure (Python venv at `/tmp/ownly-schema-build/venv`, then `rm -rf` to clean up).

**Bundle version:** v5 includes the designated `inviteeIdentity` alongside the owner certificate and ephemeral credential.

---

## 10. File map

**Go (`ndn/app/`):**
- [workspace.go:936-965](ndn/app/workspace.go#L936) — `make_fast_join_invitation` JS API.
- [workspace.go:1069-1083](ndn/app/workspace.go#L1069) — `fastJoinIdentity` struct + `toJs`.
- [workspace.go:1085-1101](ndn/app/workspace.go#L1085) — `certWireByName` helper.
- [workspace.go:1103-1151](ndn/app/workspace.go#L1103) — `makeFastJoinIdentity` core logic.
- [workspace.go:923-934](ndn/app/workspace.go#L923) — `forget_peer_identity` JS API.
- [workspace.go:381-435](ndn/app/workspace.go#L381) — `publishInvitation` (cross-schema, used by legacy `sign_and_pub_invitation` only).
- [workspace.go:1017-1067](ndn/app/workspace.go#L1017) — `signPreCert` (participant precert).
- [workspace.go:1153-1223](ndn/app/workspace.go#L1153) — `setupOwner` (workspace anchor + owner cert).
- [workspace.go:233-389](ndn/app/workspace.go#L233) — `GetWorkspace` (participant branch).
- [identity_keys.go:22](ndn/app/identity_keys.go#L22) — `ephemeralIssuer` constant.
- [identity_keys.go:253-280](ndn/app/identity_keys.go#L253) — `makeOwnerSignedIdentityCert`.
- [identity_keys.go:378-503](ndn/app/identity_keys.go#L378) — `importFastJoinIdentity`.
- [identity_keys.go:1261-1316](ndn/app/identity_keys.go#L1261) — `forgetPeerIdentityForGroup`.
- [`importBootJoinIdentityCert`](../ndn/app/identity_keys.go#L859) — dispatches a piggybacked identity or fast-join certificate by issuer.
- [boot_sync.go:563-578](ndn/app/boot_sync.go#L563) — `SignFinalCert` (180-day re-sign).
- [boot_sync.go:255-322](ndn/app/boot_sync.go#L255) — `StartBootSyncParticipant`.
- [boot_sync.go:521-555](ndn/app/boot_sync.go#L521) — `StartBootSyncOwner`.
- [schema.trust](ndn/app/schema.trust) — LVS source (the `ephemeral` rename is here).
- [schema.tlv](ndn/app/schema.tlv) — compiled binary, embedded via `//go:embed`.

**TypeScript (`src/`):**
- [services/fast-join.ts](../src/services/fast-join.ts) — v5 bundle type, serialization and parsing.
- [services/workspace-invite.ts:839-857](src/services/workspace-invite.ts#L839) — `tryFastInvite`.
- [services/workspace-invite.ts:930-948](src/services/workspace-invite.ts#L930) — `getFastJoinLink`.
- [services/workspace-invite.ts:177-186](src/services/workspace-invite.ts#L177) — `deletePeerIdentityEntries`.
- [services/workspace.ts:531-585](src/services/workspace.ts#L531) — `Workspace.join`.
- [services/ndn.ts](src/services/ndn.ts) — `import_fast_join_identity`, `make_fast_join_invitation`, `forget_peer_identity` JS API typings.
- [components/home/JoinWorkspaceModal.vue](src/components/home/JoinWorkspaceModal.vue) — fast-join detection + import UI.
- [components/InvitePeopleModal.vue:461-493](src/components/InvitePeopleModal.vue#L461) — bulk fast-join link generation + clipboard copy.
- [router/index.ts](src/router/index.ts) — `/join/:space/` route handling.

---

## 11. Glossary

- **Ephemeral cert**: a per-invitation P-256 identity cert, signed by the owner's identity cert, with issuer-id `ephemeral`. Valid for 14 days; its key signs the precert for a separate workspace key (§5.3).
- **Owner identity cert**: the owner's self-signed `#IDCERT` (`/<owner>/KEY/<kid>/identity/<v>`). Becomes a trust root on the invitee's side via `PromoteAnchor` (one of several roots in the multi-rooted trust set).
- **Workspace anchor**: the workspace's self-signed trust root (`/<owner>/wksp/KEY/<kid>/self/<v>`). Re-signs the final `user_cert` during boot sync.
- **Pre-anchor**: a transitional cert (`/<owner>/wksp/KEY/<kid>/pre/<v>`) signed by the owner's identity cert; bridges the identity cert chain to the workspace anchor.
- **Owner cert**: Alice's member cert (`/<owner>/wksp/32=owner/KEY/<kid>/anchor/<v>`), signed by the workspace anchor with issuer-id `anchor`.
- **User cert / Final cert**: a member cert for a non-owner user, signed by the workspace anchor with issuer-id `anchor`, 180-day validity. Replaces the precert after boot sync.
- **Precert**: a 14-day cert (`/<wksp>/<user>/KEY/<kid>/pre/<v>`) signed by the user's identity or ephemeral key. Legacy joins may attach a `CrossSchema` field; fast joins do not. Submitted to boot-sync for owner to re-sign as the final user cert.
- **Cross-schema**: a signed NDN Data packet carrying rules that authorise a key from outside the LVS trust schema to participate in the workspace. Attached to precerts to make them validatable.
- **Peer index**: a `cert → group → published` map, persisted via JS callbacks under `/local/peer-identities`. Tracks which peer certs have been published to which boot-sync groups.
- **Bundle**: the v5 URL envelope containing `label`, `wksp`, `psk`, `inviteeIdentity`, `ownerCert`, `ephemeralSecret` and `ephemeralCert`.
- **PromoteAnchor**: the `TrustConfig.PromoteAnchor` operation that installs a self-signed cert as a local trust root. Adds to a multi-rooted set (any root can validate a chain). The key step that lets fast-join work without testbed chaining, but not the only source of trust — the testbed root is always present too.
- **Master / Follower device**: in multi-device mode, only one owner device (the master) can perform MLS-mutating actions; followers forward to the master via directed Interests.
- **Issuer-id**: the second-to-last component of an NDN cert name (e.g. `identity`, `ephemeral`, `pre`, `anchor`, `self`). The LVS schema uses this to classify certs.
- **KD fast selector**: the local signer probe `/<wksp>/32=KD/32=fast/<user>`, resolved through LVS. It selects an owner-signed ephemeral cert for fast join without passing a frontend identity hint.
