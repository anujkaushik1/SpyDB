package share

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"math/big"
	"path/filepath"
	"time"

	"github.com/anujkaushik1/SpyDB/appdata"
)

// storeFile is share.json in SpyDB's settings folder, readable only by you:
// this computer's ID, whether it receives queries, and its certificate
// (the key encrypts the queries sent to it).
const storeFile = "share.json"

type storeDoc struct {
	Version   int    `json:"version"`
	ID        string `json:"id"`
	Receiving *bool  `json:"receiving"` // nil: never set, which is on
	Cert      string `json:"cert"`      // PEM
	Key       string `json:"key"`       // PEM
}

// loadStore reads share.json, making what is missing (the ID, the
// certificate) and writing it back. A damaged file is made again: the ID
// changes, which only makes this computer a new entry in others' lists.
func loadStore(dir string) (storeDoc, tls.Certificate, error) {
	path, err := storePath(dir)
	if err != nil {
		return storeDoc{}, tls.Certificate{}, err
	}
	var doc storeDoc
	if appdata.ReadJSON(path, &doc) != nil || doc.Version > 1 {
		doc = storeDoc{}
	}
	changed := false
	if len(doc.ID) != 32 {
		doc.ID, changed = randomHex(16), true
	}
	cert, err := tls.X509KeyPair([]byte(doc.Cert), []byte(doc.Key))
	if err != nil {
		if doc.Cert, doc.Key, err = newCertificate(); err != nil {
			return storeDoc{}, tls.Certificate{}, err
		}
		if cert, err = tls.X509KeyPair([]byte(doc.Cert), []byte(doc.Key)); err != nil {
			return storeDoc{}, tls.Certificate{}, err
		}
		changed = true
	}
	doc.Version = 1
	if changed {
		if err := appdata.WritePrivateJSON(path, doc); err != nil {
			return storeDoc{}, tls.Certificate{}, err
		}
	}
	return doc, cert, nil
}

func saveStore(dir string, doc storeDoc) error {
	path, err := storePath(dir)
	if err != nil {
		return err
	}
	return appdata.WritePrivateJSON(path, doc)
}

// storePath: share.json in SpyDB's settings folder, or in dir (tests).
func storePath(dir string) (string, error) {
	if dir != "" {
		return filepath.Join(dir, storeFile), nil
	}
	return appdata.Path(storeFile)
}

// newCertificate makes a self-signed certificate. Nobody signs it: the
// sender checks its fingerprint against the one the receiver announced.
func newCertificate() (certPEM, keyPEM string, err error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return "", "", err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	if err != nil {
		return "", "", err
	}
	tmpl := x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: "SpyDB Nearby"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().AddDate(20, 0, 0),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, &tmpl, &tmpl, &key.PublicKey, key)
	if err != nil {
		return "", "", err
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return "", "", err
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})),
		string(pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})), nil
}

// fingerprint is the SHA-256 of a certificate, as hex (the first 16 bytes:
// short enough for an mDNS TXT entry, long enough that nobody makes another
// certificate with the same one).
func fingerprint(der []byte) string {
	sum := sha256.Sum256(der)
	return hex.EncodeToString(sum[:16])
}

func certFingerprint(c tls.Certificate) (string, error) {
	if len(c.Certificate) == 0 {
		return "", errors.New("no certificate")
	}
	return fingerprint(c.Certificate[0]), nil
}

func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err) // crypto/rand doesn't fail on the systems SpyDB runs on
	}
	return hex.EncodeToString(b)
}
