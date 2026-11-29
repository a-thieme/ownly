package app

import "crypto/cipher"

func aeadSeal(c cipher.Block, nonce []byte, plaintext []byte) ([]byte, error) {
	aead, err := cipher.NewGCM(c)
	if err != nil {
		return nil, err
	}
	return aead.Seal(nil, nonce, plaintext, nil), nil
}

func aeadOpen(c cipher.Block, nonce []byte, ciphertext []byte) ([]byte, error) {
	aead, err := cipher.NewGCM(c)
	if err != nil {
		return nil, err
	}
	return aead.Open(nil, nonce, ciphertext, nil)
}
