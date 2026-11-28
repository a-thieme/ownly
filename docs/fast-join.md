# Fast-Join — Design Specification

**Status:** implemented on `dev`
**Bundle format version:** `v: 5`
**Issuer-id for ephemeral certs:** `ephemeral`

A single fast-join URL invites a new device under the NDN name designated by the owner. The device imports the owner-signed ephemeral credential and promotes the owner's self-signed identity certificate as one of its local trust anchors. The URL also carries the workspace pre-shared key (PSK) used to read legacy workspace content (§5.5). The regular LVS rules validate the fast-join precertificate through the ephemeral certificate. The traditional invitation flow instead publishes a signed cross-schema invitation under `/<wksp>/32=boot/32=INVITE/<user>/v=<ts>`; that packet travels separately from the fast-join URL.

---

## 1. Motivation

The previous invitation flow required the invitee to receive an out-of-band PSK and to trust the workspace anchor transitively through a precert signed by the owner. This had two problems:

1. **PSK must be communicated out-of-band.** The PSK is the only thing that lets a new device decrypt existing workspace SVS state.
2. **Trust is implicit.** The invitee trusts the workspace because the owner signed the user's precert. There is no in-band proof that the owner is who they claim to be.

Fast-join fixes both: a single URL carries the owner's identity cert (in-band provenance), an ephemeral identity signed by the owner (in-band trust binding), and the legacy PSK (in-band decryption key). The cross-schema invitation wire that was originally part of the bundle is no longer needed — the ephemeral cert chains to a trust root via the regular LVS schema rule, making a fallback cross-schema redundant. Legacy invites (pre-v:4 bundles) still carry and use the cross-schema.

**Non-goals:** fast-join does not change the MLS state machine — only the trust bootstrap. It is owner-only; members cannot invite. The PSK stays in-band; rotation is a separate problem.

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

The `EphemeralSecret` field carries the full signed NDN Data packet produced by [`sig.MarshalSecret`](https://github.com/named-data/ndnd/blob/69b32b042a82/std/security/signer/marshal.go#L28-L54):

```go
data, _ := spec.Spec{}.MakeData(name, &ndn.DataConfig{
    ContentType: optional.Some(ndn.ContentTypeSigningKey),
}, enc.Wire{sk}, key)
return data.Wire, nil
```

The packet name is `<invitee>/KEY/<ek-rand>`. Its content type is `ContentTypeSigningKey` (`0x09`); its content is the P-256 private key in SEC 1 `ECPrivateKey` DER format. The ephemeral key signs the packet.

Three reasons the wire must be a Data packet:

1. **Self-describing name.** Without the Data wrapper the receiver wouldn't know which key the bytes belong to — the cert (`EphemeralCert`) and the secret (`EphemeralSecret`) must agree on `<invitee>/KEY/<ek-rand>`, and that name travels in the Data's `Name` field.

2. **Key decoding and selection.** The decoder checks the packet structure and parses the private-key bytes. `importFastJoinIdentity` selects the decoded signer whose key name matches the key name in the ephemeral certificate. It verifies the *certificate signature* with the owner certificate (§5.2).

3. **Keychain storage.** Both the [directory keychain](https://github.com/named-data/ndnd/blob/69b32b042a82/std/security/keychain/keychain_dir.go) and the [JS keychain](https://github.com/named-data/ndnd/blob/69b32b042a82/std/security/keychain/keychain_js.go) use `MarshalSecret` when storing a signer. The directory keychain PEM-encodes the packet for disk. Fast join uses the same packet format: `security.DecodeFile(secret)` calls `UnmarshalSecret` to recover the signer.

[`UnmarshalSecret`](https://github.com/named-data/ndnd/blob/69b32b042a82/std/security/signer/marshal.go#L66-L101) requires the signing-key content type, a signature field, nonempty content, and a name ending in `KEY/<key-id>`. It uses the signature type to select the key parser (`ParseEcc` for this P-256 key). It checks for the presence of the signature; it does not cryptographically verify the secret packet’s self-signature. Raw private-key DER alone does not supply the packet fields the decoder needs.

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

[`parseFastJoinBundle`](../src/services/fast-join.ts#L66-L89) accepts version 5 only and requires a nonempty value for each field. The owner sends the bundle in the URL fragment, which the browser omits from the HTTP request. This version check also rejects older bundles, including the v3 format described in §9.4 with an `invitation` field.

### 2.3 The `ephemeral` issuer-id (vs `identity`)

The ephemeral cert uses a dedicated issuer-id `ephemeral`, not `identity`. This is structurally distinct from any self-signed identity cert the user may have. The LVS schema defines a dedicated macro and rule:

```
#EPHEMERAL: "KEY"/_/"ephemeral"/_
#ephemeral_cert: #user/#EPHEMERAL <= #ownerid_cert
#user_precert:  #owner/wksp/#user/#PREKEY <= #userid_cert | #ephemeral_cert
```

The issuer ID distinguishes these certificates in three places:

- `localIdentityEntries` (which filters on `At(-2) == identityIssuer`) automatically excludes ephemeral certs. The keychain UI shows only the user's real identities, never starter keys.
- Peer-index cleanup can audit "all ephemeral certs under `/<invitee>/KEY/_/ephemeral/_`" without false positives against self-signed identity certs. This eliminates the stale-cert ambiguity the previous design had.
- The two LVS rules `#ownerid_cert` and `#ephemeral_cert` are disjoint by namespace.

The Go constant [`ephemeralIssuer`](../ndn/app/identity_keys.go#L22) identifies the issuer. [`makeOwnerSignedIdentityCert`](../ndn/app/identity_keys.go#L233-L252) sets the `ephemeral` issuer ID. [`importFastJoinIdentity`](../ndn/app/identity_keys.go#L391-L418) checks it and verifies the signature with the bundled owner certificate. For a certificate piggybacked in `BootJoin.InviteeIdCert`, [`importBootJoinIdentityCert`](../ndn/app/identity_keys.go#L859-L878) routes an `ephemeral` certificate to the fast-join index and an `identity` certificate to peer identity import.

---

## 3. The trust model

### 3.1 LVS rules used by fast-join

Selected rules from [`ndn/app/schema.trust`](../ndn/app/schema.trust), compiled to [`ndn/app/schema.tlv`](../ndn/app/schema.tlv). The excerpt shows the versioned certificate-name forms.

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

All examples below use Alice (owner at `/ndn/site/alice`) and Bob (invitee at `/ndn/site/bob`), workspace `/ndn/site/alice/marketing-team`.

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

Ownly starts `TrustConfig` with the testbed root. [`promoteIdentityAnchors`](../ndn/app/identity_keys.go#L673-L772) adds verified self-signed certificates found among local keys and indexed peers. Fast-join import also promotes the bundled owner identity certificate directly. In this example Bob trusts:

```
Bob’s trust roots:
├── Built-in testbed root (app.go:449)
├── Bob's own #IDCERT (self-signed, promoted via promoteIdentityAnchors)
├── Alice’s self-signed identity cert (promoted by importFastJoinIdentity)
└── Other local or indexed peer certificates accepted by promoteIdentityAnchors
```

Bob can validate the owner-signed ephemeral credential against Alice’s promoted identity certificate. The testbed root remains available for testbed-issued certificates.

Signing relationships for Bob’s join (arrows run from signer to certificate):

```text
Testbed root → [site certificate →] Alice’s NDNCERT certificate
Testbed root → [site certificate →] Bob’s NDNCERT certificate

Alice’s self-signed owner identity (trusted on import)
  ├─→ Bob’s ephemeral certificate → Bob’s workspace precertificate (fast join)
  └─→ workspace pre-anchor ─┐
                            ├─ certificates for the same workspace anchor key
        self-signed anchor ─┘
Workspace anchor key
  ├─→ Alice’s workspace owner certificate
  ├─→ Bob’s final workspace member certificate (180 days)
  └─→ certificate list naming the pre-anchor (/<root-key>/32=auth/<v>)

Bob’s self-signed identity → Bob’s workspace precertificate (traditional join)
```

The `#user_precert` rule accepts EITHER signer:

```
#user_precert: #owner/wksp/#user/#PREKEY <= #userid_cert | #ephemeral_cert
```

The `<user>` LVS variable is shared between the data name and cert name during validation (see `lvs.go:215` — `s.Match(key, pktCtx)` reuses the data's context). So the signer cert must be for the same `<user>` as the precert itself.

Four important observations:

1. **Alice’s two certificates have different issuers.** The testbed chain validates Alice’s NDNCERT certificate. Alice signs her own `ownerid_cert`; Bob trusts it on import. The fast-join chain ends at that identity certificate.

2. **`signPreCert` is the SAME function for both paths** ([workspace.go:1067](../ndn/app/workspace.go#L1067)). It accepts whatever signer is passed in and signs the precert with it. The only difference is which signer is selected:
   - **Legacy path**: the normal local identity signer is used.
   - **Fast-join path**: `import_fast_join_identity` imports the owner-signed EK cert, then Go asks the trust schema for a signer under `/<wksp>/32=KD/32=fast/<user>`, which resolves to the ephemeral signer.
   The schema rule `#user_precert <= #userid_cert | #ephemeral_cert` validates either signer against the same precert name pattern.

3. **`signPreCert` attaches a cached invitation when one is available.** The traditional join fetches and caches the cross-schema packet. Fast join uses its imported credential instead of fetching that packet. On a fresh device the local lookup returns no invitation, and the regular LVS rule validates the precert (§5.3).

4. **The pre-anchor and self-signed anchor certify the same workspace key.** The owner signs the pre-anchor with the identity key, self-signs the anchor with the workspace key, and publishes a certificate list naming the pre-anchor. Bob’s validator can follow this CertList, check that the public keys match, and validate the pre-anchor against Alice’s trusted identity certificate before promoting the self-signed anchor. The workspace key signs final member certificates.

### 3.4 Cert name vs signer — three roles to keep straight

The KeyLocator names the verification key or certificate. For the certificates used here:

- **Self-signed**: the subject key signs its own certificate. This applies to the workspace anchor and the self-signed identity certificates.
- **Owner-signed**: KeyLocator points at an `ownerid_cert`. Used for `ephemeral_cert` (Bob's starter) and `pre-anchor` (Alice's anchor key).
- **Anchor-signed**: KeyLocator points at a `wksp_anchor` cert. Used for `owner_cert` and `user_cert` (final 180-day certs).

### 3.5 How `TrustConfig.Validate` uses the multi-rooted set

The validator ([`std/security/trust_config.go:146-392`](https://github.com/named-data/ndnd/blob/69b32b042a82/std/security/trust_config.go)) walks up the signing chain from the leaf cert toward any of the registered roots. The schema check (`schema.Check`) decides whether a given (packet, cert) pair is allowed at each step. The validator succeeds if **any** root is reachable — it does not require a single canonical chain.

Bob validates the fast-join credential using Alice’s promoted identity certificate. That validation requires no testbed certificate for Alice.

---

## 4. Owner-side issuance

### 4.1 Trigger

The master owner device generates per-invitee links in [`InvitePeopleModal.send`](../src/components/InvitePeopleModal.vue#L520-L555). For each pending invitee it calls [`tryInviteWithFastJoin(invitee, router)`](../src/services/workspace-invite.ts#L1413-L1431), which issues both the traditional invitation and a fast-join link. [`tryFastInvite`](../src/services/workspace-invite.ts#L1394-L1411) is the fast-join-only method.

### 4.2 The two-phase issuance

**Phase A — TypeScript invitation checks:**
1. Assert caller is workspace owner (`wsmeta.owner`).
2. `bootstrapOwnerMls()` — no-op if MLS group exists; creates one if needed so the master device has a real epoch to invite against.
3. Reject duplicates: throw if `inviteeProfiles` already contains the invitee name.
4. Record the invitee profile. The combined flow calls `invite(invitee.name)` to publish the traditional invitation, then calls `make_fast_join_invitation(invitee.name)` to create the link credentials. If issuance throws, it removes the profile entry.

**Certificate cleanup:** `makeFastJoinIdentity` calls [`forgetFastJoinCertForGroup(invitee, bootGroup, certData.Name())`](../ndn/app/workspace.go#L1189-L1197) with the freshly signed certificate as `keepCert`. The [cleanup helper](../ndn/app/identity_keys.go#L1254-L1317) skips that certificate, removes the matching invitee’s stale group and unscoped entries from the fast-join index, and deletes an old certificate from the keychain only when it has no remaining group entries. `rememberFastJoinCert` records the fresh certificate as pending publication for this boot group. Both first issuance and resend use this Go path; no separate `deletePeerIdentityEntries` call is needed for issuance.

**Phase B — Go-side bundle construction** ([`make_fast_join_invitation`](../ndn/app/workspace.go#L977-L1008)):

```go
fast, err := a.makeFastJoinIdentity(wkspName, invitee, identitySigner) // (1)
a.publishPendingBootFastJoinCerts()                                  // (2)
a.ExecWithConnectivity(func() {
    a.NotifyRepoJoin(client, bootGroup, dataPrefix, false)           // (3)
})
// No cross-schema invitation in the bundle. The ephemeral cert chains to the owner's
// #ownerid_cert (a trust anchor on the invitee side), so the regular
// schema rule #user_precert <= #userid_cert | #ephemeral_cert validates
// the precert without needing a fallback cross-schema.
// The cross-schema packet for a traditional join is published separately.
return fast.toJs(), nil                                              // (4)
```

Step (1) [`makeFastJoinIdentity`](../ndn/app/workspace.go#L1159-L1208) generates a P-256 key under the invitee’s name, signs the ephemeral certificate with the owner’s identity key using issuer ID `ephemeral`, and updates the fast-join index as described above. It returns `OwnerCert`, `EphemeralSecret`, `EphemeralCert` and `InviteeIdentity` (`invitee.String()`).

Step (2) [`publishPendingBootFastJoinCerts`](../ndn/app/boot_sync.go#L117-L161) loads the latest pending certificate wires for the active boot group. Each certificate keeps its name under `/<invitee>/KEY`; its wire is the content of a boot SVS publication under `/<wksp>/32=boot/32=owner`. On successful publication it saves the boot state and marks the certificate published for that group.

Step (3) [`NotifyRepoJoin`](../ndn/app/repo.go#L45-L91) publishes a `SecurityConfigObject` containing the compiled LVS schema and the gathered anchors. It sends `RepoCmd{SyncJoin: …}` to the repo’s `32=cmd` endpoint with the SVS v3 protocol, boot group, multicast prefix, and security-config name. If the repo joins, it mirrors the boot publications in passive mode. Returning the link does not confirm that the repo joined. The boot-group call passes `snapshot=false` to omit the history snapshot request.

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

[`InvitePeopleModal.vue`](../src/components/InvitePeopleModal.vue#L542-L555) displays the generated links and attempts to copy them as `email: url` lines, using the NDN name when no email is available.

---

## 5. Invitee-side import

### 5.1 Modal detection and form

If the workspace has not already been joined, `JoinWorkspaceModal.vue` opens on `/join/:space/`. The watcher at [JoinWorkspaceModal.vue:104](../src/components/home/JoinWorkspaceModal.vue#L104) detects a fast-join link:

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

The modal displays `inviteeIdentity` under **Joining as** and lets the invitee edit the dashboard label. When login is required, [the landing page](../src/components/landing/LandingLogin.vue) checks that the identity predicted from the email address or DNS domain matches `inviteeIdentity` before starting the challenge. It also checks an existing local identity before finishing login. The fast-join form hides the workspace NDN name and PSK inputs. On submit it imports the credential packets and calls `Workspace.join`.

### 5.2 Importing the invitation credentials

[`import_fast_join_identity(ephemeralSecret, ephemeralCert, ownerCert)`](../ndn/app/identity_keys.go#L361-L460) processes the three credential packets:

1. **Parse and validate the owner cert.** Read as NDN Data, check `ContentType == ContentTypeKey`, check not expired, check **self-signed** (`sig.ValidateData(data, sigCov, data)`).

2. **Insert owner cert into keychain** if not already present, then **`PromoteAnchor`** — this is the load-bearing step. `a.trust.PromoteAnchor(ownerCertData, enc.Wire{ownerCertWire})` adds Alice's identity cert to the multi-rooted trust set (see §3.3). The importer records the owner certificate as an unscoped entry in the authenticated-peer index.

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

`GetWorkspace` ([workspace.go:252](../ndn/app/workspace.go#L252)):

1. `getIdentitySignerForWorkspace(wkspName)` first tries `trust.Suggest(/<wksp>/32=KD/32=fast/<candidate-user>)`; for a fast-join invitee this resolves Bob's ephemeral signer from the imported owner-signed EK cert. If no fast-join signer exists, it falls back to the normal local identity signer.
2. `trust.Suggest` looks up local signers for `/<wksp>/32=KD` and `/<wksp>/32=RD`, and for `/<wksp>/32=PD` if a participant needs a precert.
3. **Participant branch** (Bob is not owner):
   - Look up local invitation under `/<wksp>/32=boot/32=INVITE/<idName>` (may be nil for fast-join participants; legacy participants have one published via `sign_and_pub_invitation`).
   - `signPreCert(wkspName, identitySigner, invitation)` generates Bob’s workspace key and signs its precert under `/<wksp>/<user>/KEY/<kid>/pre/<v>` for 14 days. It attaches the cached `invitation` as `CrossSchema` if present. A fresh fast-join device has the ephemeral signer and needs no cached invitation.
4. `StartBootSyncParticipant` publishes a `BootJoin` containing the full name of the precert and, when available, the participant’s own identity certificate.

### 5.4 Boot-sync final cert issuance

The owner's `ownerSub` ([boot_sync.go:358](../ndn/app/boot_sync.go#L358)) processes the precert:

- Schema-validates the precert via `client.ValidateExt`. The `#user_precert <= #userid_cert | #ephemeral_cert` rule succeeds because:
  - In the **fast-join** case, Bob’s ephemeral key signed the precert. Alice already recorded the ephemeral certificate when issuing the invitation.
  - In the **legacy** case, the precert is signed by Bob's own self-signed `#IDCERT` (`#userid_cert` rule), which is a self-signed root in Alice's keychain.
  - Both cases satisfy the alternation. The `<user>` LVS context variable ensures the signer cert is for the same `<user>` as the precert.
- Calls `SignFinalCert(preWire, rootSigner)` ([boot_sync.go:582](../ndn/app/boot_sync.go#L582)):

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
- Bob's [`participantSub`](../ndn/app/boot_sync.go#L233-L270) parses the final cert from the content of the owner's boot publication. It checks that the cert has type `ContentTypeKey` and has not expired, then inserts it into Bob's keychain and stores it under the certificate's name. The callback does not separately verify the enclosed certificate's signature.

### 5.5 DSK round-trip and MLS join

Once Bob has the final cert:

- [DSK exchange](../src/services/workspace.ts#L737-L769): Bob publishes his X25519 public key in a request to the root SVS group. A member with the DSK publishes a [signed response](../ndn/app/encrypt.go#L57-L117) under `/<wksp>/root/32=DSK/<requester-public-key>/<version>`. Bob fetches the response, decrypts the DSK, saves it and acknowledges receipt. `set_encrypt_keys(psk, dsk)` installs the `legacy` content key derived with HKDF-SHA256 from the concatenated PSK and DSK.
- MLS key package ref published to SVS. Alice's master device calls `OpenMlsLiteGroup.addMembers([bobKp])` and merges the commit, advancing the epoch. Bob receives the Welcome and joins the MLS group.

Workspace startup waits for the DSK exchange but does not wait for the MLS Welcome.

---

## 6. URL, modal, and frontend flow

- **Trigger:** On `/join/:space/`, the [dashboard](../src/views/DashboardView.vue#L95-L123) unescapes the workspace NDN name and opens an already-joined workspace directly. Otherwise it opens [JoinWorkspaceModal.vue](../src/components/home/JoinWorkspaceModal.vue).
- **Detection:** Generated links carry `#fj=...`. The modal also accepts `?fj=...` when supplied; it cannot recover a stripped fragment.
- **Form:** the dashboard label is editable; **Joining as** displays the designated identity. If the device lacks a local identity key, the modal offers to generate one before importing the credentials. It then decodes the hex PSK and calls `Workspace.join(label, name, false, pskBuf, null)`.
- **Result:** navigates to `/<escaped-wksp>/` and shows the workspace dashboard. For `/ndn/site/alice/marketing-team`, the route is `/ndn-site-alice-marketing--team/`, independent of the display label.

Each issuance creates a fresh ephemeral certificate. Reopening the same URL reuses the issued credential (§9.2).

---

## 7. Worked example

### 7.1 Cast and starting state

- **Alice** owns `/ndn/site/alice`. Her self-signed identity cert is `/ndn/site/alice/KEY/<alice-kid>/identity/<alice-v>`.
- **Bob** is at `/ndn/site/bob`. He's never been in this workspace.
- **Workspace:** `/ndn/site/alice/marketing-team`, display label `MarketingTeam`.
- Workspace has PSK `<psk>`, DSK `<dsk>`, and a newly created MLS group at epoch 0 with Alice as sole member.
- The workspace boot-sync group `/<wksp>/32=boot` is running with publisher `32=owner`. The repo at `/ndn/edu/ucla/ndnd/repo` is mirroring it.

Bob's keychain (T=0): testbed root cert, Bob's NDNCERT testbed cert, Bob's self-signed identity cert. No workspace keys.

### 7.2 T = 0: Alice invites Bob

Alice selects `/ndn/site/bob` in `InvitePeopleModal` and generates the link. `tryInviteWithFastJoin` checks ownership, calls `bootstrapOwnerMls` (Alice’s group already exists), rejects duplicate invitees, and records Bob’s profile. It publishes the traditional invitation and then requests Bob’s fast-join credential.

For the traditional join, `sign_and_pub_invitation` signs a cross-schema packet named `/<wksp>/32=boot/32=INVITE/ndn/site/bob/v=<ts>`. The rule’s `NamePrefix` is `/<wksp>/ndn/site/bob/KEY/_/pre`, its `KeyLocator` is `/ndn/site/bob/KEY`, and its validity ends 50 years after issuance. The owner stores the signed packet and publishes it in a `RepoCmd.BlobFetch` on the boot group. Bob’s fast-join URL uses the regular LVS trust path instead of embedding that packet.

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
                  ContentType=ContentTypeSigningKey (0x09), content=SEC 1 ECPrivateKey DER
                // Import decodes this named Data packet and matches its key name (§2.1.1).
bootGroup     := /<wksp>/32=boot
forgetFastJoinCertForGroup(bob, bootGroup, ephemeralCert.Name()) // keep the newly issued cert
rememberFastJoinCert(ephemeralCertWire, {Group: bootGroup, Published: false})
publishPendingBootFastJoinCerts:
  → publish the cert wire as content of /<wksp>/32=boot/32=owner/t=<boot>/seq=<n>/v=0
  → persist state and mark the cert published

NotifyRepoJoin:
  → publish SecurityConfigObject{Schema, Anchors} under the testbed identity
  → send RepoCmd{SyncJoin: …} to /ndn/edu/ucla/ndnd/repo/32=cmd to request the join
  → if the repo joins, it mirrors boot publications in passive mode (§4.2)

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
// The serializer encodes the three credential packets and the UTF-8 JSON envelope as base64url.
const url = `${origin}/join/${escapeUrlName(wksp)}/#fj=${bundle}`;
```

Alice sends the URL to Bob over an authenticated, confidential channel.

### 7.5 T = days later: Bob clicks the URL

`JoinWorkspaceModal.vue` detects `#fj=`, calls `parseFastJoinBundle`, saves the parsed bundle in `fastJoin.value`, and prefills the workspace name, label and PSK. Bob sees **Joining as `/ndn/site/bob`** and can edit the label; the workspace NDN name and PSK inputs are hidden.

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

### 7.8 T ≈ +200 ms: Bob publishes the precert’s full name

`GetWorkspace(name, ignore)`:

1. `getIdentitySignerForWorkspace(/<wksp>)` probes `/<wksp>/32=KD/32=fast/<candidate-user>` through LVS and returns `bobEphemeralSigner`.
2. `trust.Suggest` looks for local `/<wksp>/32=KD` and `/<wksp>/32=RD` signers; when Bob needs a precert it also checks `/<wksp>/32=PD`.
3. Participant branch. `client.Store().Get(/<wksp>/32=boot/32=INVITE/ndn/site/bob, true)` returns nil on Bob's fresh device. The precert validates against the regular schema rule without cross-schema invitation bytes.
4. `signPreCert(wkspName, bobEphemeralSigner, enc.Wire{invitation})`:
   - `userName := /<wksp>/ndn/site/bob`
   - `userKeyName := /<wksp>/ndn/site/bob/KEY/<user-kid>`
   - `userSigner := KeygenEcc(userKeyName, P-256)`
   - `identityCertName := /.../8b3f9c2e1a0d4756/ephemeral/<v>` (the ephemeral cert)
   - `identityCtxSigner := WithKeyLocator(bobEphemeralSigner, identityCertName)`
   - `preCertWire := SignCert` with Signer=identityCtxSigner, IssuerId="pre", NotAfter=+14d, and the supplied wire as `CrossSchema`
   - Result: `/<wksp>/ndn/site/bob/KEY/<user-kid>/pre/<pre-v>`
   - `keychain.InsertKey(userSigner); keychain.InsertCert(preCertWire.Join())`
5. Bob publishes `BootJoin` with his precert’s full name and his local identity certificate.

### 7.9 T ≈ +500 ms: Alice signs the final cert

Alice’s `ownerSub` receives Bob’s `BootJoin`:

- Alice fetches the precert by its full name and validates its signature against Bob’s ephemeral certificate, which she issued in §7.3. `client.ValidateExt` checks the `#user_precert <= #ephemeral_cert <= #ownerid_cert` chain. Alice already has her own identity certificate; Bob promoted his copy on import (§7.7).
- `SignFinalCert(preWire, rootSigner)`:
  - `Data = certData` (Bob's user-key Data packet)
  - `Signer = rootCtxSigner` (workspace anchor with KeyLocator = anchor cert)
  - `IssuerId = "anchor"`
  - `NotAfter = now + 180d`
  - Result: `/<wksp>/ndn/site/bob/KEY/<user-kid>/anchor/<final-v>` — satisfies `#user_cert <= #wksp_anchor`.
- Alice inserts the final cert locally, stores it, publishes it back to boot-sync SVS.

### 7.10 T ≈ +550 ms: Bob receives final cert

Bob's `participantSub` receives the published final cert and `keychain.InsertCert(finalCertWire)`.

### 7.11 After certificate issuance: DSK round-trip

Bob's `findDskRoutine`:

- Generates X25519 ephemeral keypair.
- Publishes `DSKRequest` to the root SVS group and fetches the response under `/<wksp>/root/32=DSK/<Bob-public-key>`.
- The responder [waits to suppress duplicate replies](../ndn/app/workspace.go#L1791-L1804), then derives an AES key using X25519 and HKDF-SHA256 and encrypts the 32-byte DSK block by block. Bob derives the same key, decrypts the DSK and acknowledges receipt.
- Workspace setup calls `api.set_encrypt_keys(pskBuf, dsk)`. Workspace publications use AES-GCM with the active session key.

### 7.12 After DSK setup: MLS join

- `requestMlsJoin` publishes Bob's MLS key package ref to SVS. Startup can return without waiting for his Welcome.
- Alice's master device calls `OpenMlsLiteGroup.addMembers([bobKp])` and merges the commit. Adding Bob advances the epoch from 0 to 1 here (`e → e+1` for a group at epoch `e`). Bob receives the Welcome and joins at the new epoch.

### 7.13 After the Welcome: Bob sends "Hi Alice!"

`WorkspaceChat.sendMessage` adds the message to a Y.Array. The Yjs binary update is bundled, encrypted with the epoch-1 MLS exporter secret (`ownly/svs/aead`, 32 bytes), wrapped in `AeadBlock{TLV 0xC6}`, published to SVS. Alice's SVS subscriber decrypts and applies the Yjs update. Alice sees "Hi Alice!".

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
ephemeral/  /ndn/site/bob/KEY/8b3f9c2e1a0d4756/ephemeral/<bob-ek-v>      (issued by Alice, tracked in the fast-join index)
pre/        /<wksp>/ndn/site/bob/KEY/<user-kid>/pre/<pre-v>             (peer precert)
anchor/     /<wksp>/ndn/site/bob/KEY/<user-kid>/anchor/<final-v>         (peer final cert, signed by Alice)
```

Bob appears in Alice's dashboard. Alice can remove him via the standard member-removal flow, which calls `deletePeerIdentityEntries(bob)` to clean up his peer index entry.

### 7.15 Re-visit on a fresh device (T = a week later)

On a fresh browser Bob re-parses the URL and re-runs `importFastJoinIdentity`. The key `8b3f9c2e1a0d4756` is absent locally, so the importer inserts the invitation’s existing ephemeral key and certificate. `Workspace.join` assigns this device a fresh `deviceId`; on MLS admission it gets its own leaf for the same NDN account.

---

## 8. Security properties

### 8.1 Trust chain

`TrustConfig` is multi-rooted (see §3.3). After fast-join, Bob's trust roots include:

- The built-in testbed root.
- Bob's own self-signed identity cert.
- **Alice's self-signed identity cert** (promoted via `PromoteAnchor` in `importFastJoinIdentity`, see §5.2 step 2).
- Other eligible self-signed local and indexed peer certificates (§3.3).

Alice’s self-signed identity certificate anchors Bob’s fast-join credential. The separate NDNCERT chain ends at the testbed root (§3.3).

### 8.2 Threat model

| Threat | Mitigation |
|---|---|
| Forged bundle (attacker creates a fake bundle pointing at a workspace they don't own) | The owner cert in the bundle is self-signed; the invitee promotes it as a trust anchor. **Gap:** no check against previously-known owner cert for the same key name. See §9.1. |
| MITM during URL sharing | TLS provides transport security. The bundle itself is not encrypted (intentional, the PSK must be readable). |
| Replayed bundle (same URL used twice) | Each issuance generates a fresh ephemeral certificate. A second import of that URL uses the same invitation key and certificate; if admitted to MLS, a new device joins as a separate leaf. The URL has no one-time-use marker. |
| Stale bundle (> 14 days old) | `import_fast_join_identity` checks `CertIsExpired` and refuses. |
| Bundle modified in transit (attacker swaps the owner cert) | The ephemeral cert's signature is verified against the owner cert on the invitee side. If the owner cert is swapped, the signature check fails. |
| Owner loses control of their identity cert (key compromise) | Out of scope — same as for any PKI. The owner can re-issue trust anchors via the standard cert rotation flow. |

### 8.3 What fast-join does NOT protect

- **Content keys.** A holder of the PSK and DSK can derive the `legacy` key. An MLS-encrypted publication requires the key for the epoch named in the publication.
- **Invitation credentials.** Forwarding the link gives the recipient the designated invitee’s starter private key and the workspace PSK. Neither the link nor the PSK alone grants MLS membership or access to all encrypted history.
- **Repudiation.** Once the invitee joins, they have the same access as any other member. No time-limited access.

---

## 9. Open issues

### 9.1 Trust-on-first-use for the owner cert

The importer verifies the owner certificate’s self-signature. On first use the invitee relies on the channel that delivered the URL to associate the certificate with the intended owner.

Separate invitees may receive different self-signed certificates for the same owner name. Each validates signatures using its own locally promoted key; a matching NDN name does not establish that they received the same key.

Comparing the received key with an independently verified owner key would provide a continuity check. V5 imports the supplied owner certificate (§5.2).

### 9.2 Bundle replay

The invitation credential is generated at issuance. Opening the same link on another device imports the same credential; the URL does not record prior use. MLS admission still requires the owner to accept the device’s key package (§7.12).

### 9.3 PSK leakage

The base64url envelope contains the PSK in hex. Anyone with the link can read it. The DSK is obtained separately (§5.5). With both values a device can read content under the `legacy` session key. Rotating an MLS epoch changes the key for subsequent MLS publications; it does not replace a previously distributed PSK.

### 9.4 Cross-schema validity — RESOLVED in v: 4

Fast-join bundles no longer carry a cross-schema invitation wire. The ephemeral cert chains to a trust anchor (the owner's promoted `ownerid_cert`) via the regular schema rule `#user_precert <= #userid_cert | #ephemeral_cert`, eliminating the need for a fallback cross-schema.

The earlier v3 bundle described here carried a cross-schema packet with a 50-year validity period, longer than the 14-day ephemeral certificate. The v5 parser rejects those bundles. The traditional invitation still uses the long-lived cross-schema packet (§7.2), independently of the fast-join URL.

The 14-day ephemeral cert validity itself remains a concern (a slow invitee would find their ephemeral cert expired on first use). The mitigation is the same as before: invitee should accept the bundle within 14 days. Owner can issue a fresh fast-join bundle if the original expires.

### 9.5 No bundle signature

The owner’s signature covers the ephemeral certificate. The JSON envelope, including its `inviteeIdentity`, `wksp`, and `psk` fields, has no bundle-level signature.

### 9.6 No owner cert expiry vs latest version check

The importer checks certificate validity at import time. It does not fetch a newer owner certificate or consult a revocation list during that check.

### 9.7 The `ephemeral` issuer-id rename

The ephemeral certificate uses issuer ID `ephemeral` rather than `identity`. This keeps starter credentials distinct from self-signed user identities for certificate cleanup, keychain display, and LVS matching (§2.3). Implementation:

- [ndn/app/identity_keys.go:22](../ndn/app/identity_keys.go#L22) — `var ephemeralIssuer = enc.NewGenericComponent("ephemeral")`.
- [ndn/app/identity_keys.go:233](../ndn/app/identity_keys.go#L233) — `makeOwnerSignedIdentityCert` uses `ephemeralIssuer`.
- [ndn/app/identity_keys.go:391](../ndn/app/identity_keys.go#L391) — `importFastJoinIdentity` checks `At(-2) == ephemeralIssuer`.
- [`importBootJoinIdentityCert`](../ndn/app/identity_keys.go#L859-L878) handles both `identity` and `ephemeral` issuers.
- [ndn/app/schema.trust:18-19](../ndn/app/schema.trust#L18) — `#EPHEMERAL` macro.
- [ndn/app/schema.trust:74](../ndn/app/schema.trust#L74) — `#ephemeral_cert` rule; [`#user_precert`](../ndn/app/schema.trust#L88) accepts either signer.

**Build impact:** Changes to the LVS rules require recompiling `schema.trust` to `schema.tlv` with the python-ndn LVS compiler. [The Go application embeds the compiled bytes](../ndn/app/workspace.go#L48-L49). Updating the v5 bundle documentation requires no schema change.

**Bundle version:** The v4 documentation described the three binary credentials without a cross-schema field. V5 retains those credentials, the workspace name, label and PSK, and requires the designated `inviteeIdentity`. The traditional invitation remains available separately.

---

## 10. File map

**Go (`ndn/app/`):**
- [workspace.go:977](../ndn/app/workspace.go#L977) — `make_fast_join_invitation` JS API.
- [workspace.go:1122](../ndn/app/workspace.go#L1122) — `fastJoinIdentity` struct + `toJs`.
- [workspace.go:1141](../ndn/app/workspace.go#L1141) — `certWireByName` helper.
- [workspace.go:1159](../ndn/app/workspace.go#L1159) — `makeFastJoinIdentity` core logic.
- [workspace.go:964](../ndn/app/workspace.go#L964) — `forget_peer_identity` JS API.
- [workspace.go:416](../ndn/app/workspace.go#L416) — `publishInvitation` (cross-schema, used by legacy `sign_and_pub_invitation` only).
- [workspace.go:1067](../ndn/app/workspace.go#L1067) — `signPreCert` (participant precert).
- [workspace.go:1210](../ndn/app/workspace.go#L1210) — `setupOwner` (workspace anchor + owner cert).
- [workspace.go:252](../ndn/app/workspace.go#L252) — `GetWorkspace` (participant branch).
- [identity_keys.go:22](../ndn/app/identity_keys.go#L22) — `ephemeralIssuer` constant.
- [identity_keys.go:233](../ndn/app/identity_keys.go#L233) — `makeOwnerSignedIdentityCert`.
- [identity_keys.go:361](../ndn/app/identity_keys.go#L361) — `importFastJoinIdentity`.
- [`forgetFastJoinCertForGroup` and `forgetPeerIdentityForGroup`](../ndn/app/identity_keys.go#L1306-L1331) — clean the fast-join and authenticated-peer indexes, respectively.
- [`importBootJoinIdentityCert`](../ndn/app/identity_keys.go#L859) — dispatches a piggybacked identity or fast-join certificate by issuer.
- [boot_sync.go:582](../ndn/app/boot_sync.go#L582) — `SignFinalCert` (180-day re-sign).
- [boot_sync.go:275](../ndn/app/boot_sync.go#L275) — `StartBootSyncParticipant`.
- [boot_sync.go:541](../ndn/app/boot_sync.go#L541) — `StartBootSyncOwner`.
- [schema.trust](../ndn/app/schema.trust) — LVS source (the `ephemeral` rename is here).
- [schema.tlv](../ndn/app/schema.tlv) — compiled binary, embedded via `//go:embed`.

**TypeScript (`src/`):**
- [services/fast-join.ts](../src/services/fast-join.ts) — v5 bundle type, serialization and parsing.
- [Workspace invitation methods](../src/services/workspace-invite.ts#L1394-L1446) — `tryFastInvite`, `tryInviteWithFastJoin`, and `resendFastInvite`.
- [`getFastJoinLink`](../src/services/workspace-invite.ts#L1476-L1489) — v5 URL construction.
- [services/workspace-invite.ts:265](../src/services/workspace-invite.ts#L265) — `deletePeerIdentityEntries`.
- [services/workspace.ts:679](../src/services/workspace.ts#L679) — `Workspace.join`.
- [services/ndn.ts](../src/services/ndn.ts) — `import_fast_join_identity`, `make_fast_join_invitation`, `forget_peer_identity` JS API typings.
- [components/home/JoinWorkspaceModal.vue](../src/components/home/JoinWorkspaceModal.vue) — fast-join detection + import UI.
- [InvitePeopleModal.vue](../src/components/InvitePeopleModal.vue#L520-L555) — bulk invitation issuance, fast-join link generation, and clipboard copy.
- [router/index.ts](../src/router/index.ts) — `/join/:space/` route handling.

---

## 11. Glossary

- **Ephemeral cert**: a per-invitation P-256 identity cert, signed by the owner's identity cert, with issuer-id `ephemeral`. Valid for 14 days; its key signs the precert for a separate workspace key (§5.3).
- **Owner identity cert**: the owner's self-signed `#IDCERT` (`/<owner>/KEY/<kid>/identity/<v>`). Becomes a trust root on the invitee's side via `PromoteAnchor` (one of several roots in the multi-rooted trust set).
- **Workspace anchor**: the workspace's self-signed trust root (`/<owner>/wksp/KEY/<kid>/self/<v>`). Re-signs the final `user_cert` during boot sync.
- **Pre-anchor**: a transitional cert (`/<owner>/wksp/KEY/<kid>/pre/<v>`) signed by the owner's identity cert; bridges the identity cert chain to the workspace anchor.
- **Owner cert**: Alice's member cert (`/<owner>/wksp/32=owner/KEY/<kid>/anchor/<v>`), signed by the workspace anchor with issuer-id `anchor`.
- **User cert / Final cert**: a member cert for a non-owner user, signed by the workspace anchor with issuer-id `anchor`, 180-day validity. Replaces the precert after boot sync.
- **Precert**: a 14-day cert (`/<wksp>/<user>/KEY/<kid>/pre/<v>`) signed by the user's identity or ephemeral key. Legacy joins may attach a cached cross-schema invitation; fast join needs no cross-schema invitation bytes. `BootJoin` names the precert for the owner to fetch and re-sign as the final user cert.
- **Cross-schema**: a signed NDN Data packet carrying rules that authorise a key from outside the LVS trust schema to participate in the workspace. A traditional join can attach it to a precert.
- **Peer index**: a `cert → group → published` map, persisted via JS callbacks under `/local/peer-identities`. Tracks which peer certs have been published to which boot-sync groups. Fast-join ephemeral certificates use a separate publication index, `/local/fast-join-ephemeral-certificates`.
- **Bundle**: base64url-encoded v5 JSON envelope with `v: 5`, `label`, `wksp`, `psk`, `inviteeIdentity`, and three base64url-encoded binary fields (`ownerCert`, `ephemeralSecret`, `ephemeralCert`), carried in the URL fragment.
- **PromoteAnchor**: the `TrustConfig.PromoteAnchor` operation that installs a self-signed cert as a local trust root. Adds to a multi-rooted set (any root can validate a chain). The key step that lets fast-join work without testbed chaining, but not the only source of trust — the testbed root is always present too.
- **Master / Follower device**: in multi-device mode, only one owner device (the master) can perform MLS-mutating actions; followers forward to the master via directed Interests.
- **Issuer-id**: the second-to-last component of an NDN cert name (e.g. `identity`, `ephemeral`, `pre`, `anchor`, `self`). The LVS schema uses this to classify certs.
- **KD fast selector**: the local signer probe `/<wksp>/32=KD/32=fast/<user>`, resolved through LVS. It selects an owner-signed ephemeral cert for fast join without passing a frontend identity hint.

---

*Bundle format: v5. Traditional invitations carry the cross-schema separately; `#user_precert` accepts either a `#userid_cert` or an `#ephemeral_cert` signer.*
