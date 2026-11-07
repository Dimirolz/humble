package harness

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"hash/crc32"
	"os"
	"path/filepath"

	"github.com/klauspost/compress/zstd"
)

var castagnoli = crc32.MakeTable(crc32.Castagnoli)

// Canonical is a part file with every section stored raw: flags 0, clen = rawLen, CRC of the raw
// bytes, offsets recomputed; the rest of the header verbatim. Written independently of the Rust
// version (store/src/canon.rs), so equal digests from both are a real cross-check.
func Canonical(b []byte) ([]byte, error) {
	bad := errors.New("canonical: malformed part")
	if len(b) < 20 || string(b[:8]) != "HMBLPART" {
		return nil, bad
	}
	hl := int(binary.LittleEndian.Uint32(b[12:16]))
	if len(b) < 20+hl {
		return nil, bad
	}
	head, data := b[20:20+hl], b[20+hl:]
	i := 0
	uv := func() uint64 {
		v, k := binary.Uvarint(head[i:])
		if k <= 0 {
			panic(bad)
		}
		i += k
		return v
	}
	sv := func() {
		_, k := binary.Varint(head[i:])
		if k <= 0 {
			panic(bad)
		}
		i += k
	}
	var out []byte
	err := func() (err error) {
		defer func() {
			if r := recover(); r != nil {
				err = bad
			}
		}()
		sl := int(uv())
		i += sl
		sv()
		uv()
		sv()
		sv()
		uv()
		uv()
		nb := uv()
		for k := uint64(0); k < nb; k++ {
			uv()
			uv()
		}
		nh := append([]byte(nil), head[:i]...)
		nsec := uv()
		nh = binary.AppendUvarint(nh, nsec)
		var body []byte
		dec, _ := zstd.NewReader(nil)
		defer dec.Close()
		for k := uint64(0); k < nsec; k++ {
			off, clen, rawLen := int(uv()), int(uv()), int(uv())
			flags := head[i+4]
			i += 5
			src := data[off : off+clen]
			raw := src
			if flags&1 != 0 {
				if raw, err = dec.DecodeAll(src, nil); err != nil {
					return err
				}
			}
			if len(raw) != rawLen {
				return bad
			}
			nh = binary.AppendUvarint(nh, uint64(len(body)))
			nh = binary.AppendUvarint(nh, uint64(len(raw)))
			nh = binary.AppendUvarint(nh, uint64(len(raw)))
			nh = binary.LittleEndian.AppendUint32(nh, crc32.Checksum(raw, castagnoli))
			nh = append(nh, 0)
			body = append(body, raw...)
		}
		if i != len(head) {
			return bad
		}
		out = append(out, b[:12]...)
		out = binary.LittleEndian.AppendUint32(out, uint32(len(nh)))
		out = binary.LittleEndian.AppendUint32(out, crc32.Checksum(nh, castagnoli))
		out = append(out, nh...)
		out = append(out, body...)
		return nil
	}()
	return out, err
}

func CanonicalDigest(b []byte) (string, error) {
	c, err := Canonical(b)
	if err != nil {
		return "", err
	}
	h := sha256.Sum256(c)
	return hex.EncodeToString(h[:]), nil
}

// DirParts lists the live parts of a store directory from its MANIFEST: "site/day" -> path.
func DirParts(dir string) (map[string]string, error) {
	b, err := os.ReadFile(filepath.Join(dir, "MANIFEST"))
	if err != nil {
		return nil, err
	}
	body := b[:len(b)-4]
	var m struct {
		Parts []struct {
			Site string `json:"site"`
			Day  int64  `json:"day"`
			File string `json:"file"`
		} `json:"parts"`
	}
	if err := jsonUnmarshal(body, &m); err != nil {
		return nil, err
	}
	out := map[string]string{}
	for _, p := range m.Parts {
		out[p.Site+"/"+itoa(p.Day)] = filepath.Join(dir, "parts", p.File)
	}
	return out, nil
}

// DirDigests returns the exact and canonical digests of every live part of a directory.
func DirDigests(dir string) (sha, canon map[string]string, err error) {
	ps, err := DirParts(dir)
	if err != nil {
		return nil, nil, err
	}
	sha, canon = map[string]string{}, map[string]string{}
	for k, p := range ps {
		b, err := os.ReadFile(p)
		if err != nil {
			return nil, nil, err
		}
		h := sha256.Sum256(b)
		sha[k] = hex.EncodeToString(h[:])
		if canon[k], err = CanonicalDigest(b); err != nil {
			return nil, nil, err
		}
	}
	return sha, canon, nil
}

// SameBytes reports whether two files are byte-identical.
func SameBytes(a, b string) (bool, error) {
	x, err := os.ReadFile(a)
	if err != nil {
		return false, err
	}
	y, err := os.ReadFile(b)
	if err != nil {
		return false, err
	}
	return bytes.Equal(x, y), nil
}
