//go:build js && wasm

package app

import (
	"crypto/aes"
	"crypto/cipher"
	"encoding/binary"
	"fmt"
	"strconv"
	"strings"

	"github.com/UCLA-IRL/ownly/ndn/app/tlv"
	enc "github.com/named-data/ndnd/std/encoding"
)

func isMLSSessionID(id string) bool {
	group, suffix, ok := strings.Cut(id, ":")
	if !ok || group == "" {
		return false
	}
	_, err := strconv.ParseUint(suffix, 10, 64)
	return err == nil
}

// A Welcome never gives a new member the creator's epoch-zero key.
func canWaitForKey(b *tlv.AeadBlock) bool {
	return isMLSSessionID(b.SessionID) && !(b.CreatorOnly && strings.HasSuffix(b.SessionID, ":0"))
}

func (a *App) installEncryptKey(sessionID string, key []byte) error {
	if !isMLSSessionID(sessionID) {
		return fmt.Errorf("expected an MLS group:epoch session ID")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return err
	}

	a.aes = block
	a.sessionId = sessionID

	ring := []SessionCipher{{SessionId: sessionID, AES: block}}
	for _, e := range a.keyRing {
		if e.SessionId == sessionID {
			continue
		}
		ring = append(ring, e)
	}
	a.keyRing = ring
	return nil
}

func (a *App) cipherForSession(sessionID string) cipher.Block {
	if a.sessionId == sessionID && a.aes != nil {
		return a.aes
	}
	for _, e := range a.keyRing {
		if e.SessionId == sessionID {
			return e.AES
		}
	}
	return nil
}

func (a *App) encryptPub(pub *tlv.Message, seq uint64) (*tlv.Message, error) {
	if a.aes == nil {
		return nil, fmt.Errorf("AES key not set")
	}

	iv := make([]byte, 12) // 96-bit IV
	binary.BigEndian.PutUint32(iv[0:], uint32(a.ivb))
	binary.BigEndian.PutUint64(iv[4:], a.ivb+seq)
	ciphertext, err := aeadSeal(a.aes, iv, pub.Encode().Join())
	if err != nil {
		return nil, err
	}

	return &tlv.Message{
		AeadBlock: &tlv.AeadBlock{
			SessionID:   a.sessionId,
			IV:          iv,
			Ciphertext:  ciphertext,
			CreatorOnly: strings.HasSuffix(a.sessionId, ":0"),
		},
	}, nil
}

func (a *App) decryptPub(pub *tlv.Message) (*tlv.Message, error) {
	if pub.AeadBlock == nil {
		if pub.YjsDelta != nil {
			return nil, fmt.Errorf("plaintext Yjs update")
		}
		return pub, nil
	}

	aes := a.cipherForSession(pub.AeadBlock.SessionID)
	if aes == nil {
		return nil, fmt.Errorf("no cipher for session ID %s", pub.AeadBlock.SessionID)
	}

	iv := pub.AeadBlock.IV
	ct := pub.AeadBlock.Ciphertext
	plaintext, err := aeadOpen(aes, iv, ct)
	if err != nil {
		return nil, err
	}

	return tlv.ParseMessage(enc.NewBufferView(plaintext), true)
}
