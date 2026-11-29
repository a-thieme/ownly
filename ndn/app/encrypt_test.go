//go:build js && wasm

package app

import (
	"bytes"
	"encoding/hex"
	"testing"

	"github.com/UCLA-IRL/ownly/ndn/app/tlv"
	enc "github.com/named-data/ndnd/std/encoding"
)

func TestWorkspaceContentNeedsKey(t *testing.T) {
	a := new(App)
	delta := &tlv.Message{YjsDelta: &tlv.YjsDelta{UUID: "doc", Binary: []byte{1}}}
	if _, err := a.encryptPub(delta, 1); err == nil {
		t.Fatal("published Yjs without a key")
	}
	if _, err := a.decryptPub(delta); err == nil {
		t.Error("accepted plaintext Yjs")
	}
	kp := &tlv.MlsBlobRef{Invitee: "member", BlobName: "/kp", SessionId: "prejoin"}
	transition := &tlv.MlsBlobRef{Invitee: "member", BlobName: "/transition", SessionId: "abcd:1"}
	for _, control := range []*tlv.Message{{MlsKeyPackage: kp}, {MlsWelcome: transition}, {MlsCommit: transition}} {
		if got, err := a.decryptPub(control); err != nil || got != control {
			t.Fatalf("keyless MLS control was not delivered: %v", err)
		}
	}
	for _, id := range []string{"legacy", "prejoin"} {
		if err := a.installEncryptKey(id, make([]byte, 32)); err == nil {
			t.Errorf("accepted %q as a workspace content epoch", id)
		}
	}
}

func TestWorkspaceMLSHistoryAndClear(t *testing.T) {
	// Encoded by dev before the migration with an all-zero test key.
	wire, err := hex.DecodeString("c636c706616263643a30c80c050607080102030405060732ca1e52d7db20a9f5a7be2b25d61174820d31a9d7f7b558677c410d2d784c498f")
	if err != nil {
		t.Fatal(err)
	}
	old, err := tlv.ParseMessage(enc.NewBufferView(wire), true)
	if err != nil {
		t.Fatal(err)
	}
	a := new(App)
	if err := a.installEncryptKey("abcd:0", make([]byte, 32)); err != nil {
		t.Fatal(err)
	}
	// The old wire remains unmarked; new solo publications identify data only the creator can read.
	first, err := a.encryptPub(&tlv.Message{YjsDelta: &tlv.YjsDelta{UUID: "first", Binary: []byte{1}}}, 1)
	if err != nil {
		t.Fatal(err)
	}
	first, err = tlv.ParseMessage(enc.NewWireView(first.Encode()), false)
	if err != nil || first.AeadBlock == nil || canWaitForKey(first.AeadBlock) || !canWaitForKey(old.AeadBlock) {
		t.Fatalf("only the marked, new epoch-zero publication can be skipped without its key: %v", err)
	}
	if err := a.installEncryptKey("abcd:1", bytes.Repeat([]byte{1}, 32)); err != nil {
		t.Fatal(err)
	}
	msg, err := a.decryptPub(old)
	if err != nil || msg.YjsDelta == nil || msg.YjsDelta.UUID != "doc" || !bytes.Equal(msg.YjsDelta.Binary, []byte{1}) {
		t.Fatalf("could not read the earlier MLS update: %v", err)
	}
	current, err := a.encryptPub(msg, 1)
	if err != nil || current.AeadBlock == nil || current.AeadBlock.SessionID != "abcd:1" || current.AeadBlock.CreatorOnly {
		t.Fatalf("did not write with the current MLS key: %v", err)
	}
	a.resetWorkspaceKeys()
	for _, pub := range []*tlv.Message{old, current} {
		if _, err := a.decryptPub(pub); err == nil {
			t.Fatal("read an MLS update after clearing keys")
		}
	}
	if _, err := a.encryptPub(msg, 2); err == nil {
		t.Fatal("published after clearing keys")
	}
}
