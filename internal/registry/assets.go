package registry

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

const (
	assetIconFile      = "icon.svg"
	assetReadmeFile    = "README.md"
	assetColorIconFile = "color-icon.svg"
	assetMarkerFile    = ".extracted"

	maxIconAssetBytes      = 512 * 1024      // 512 KiB
	maxReadmeAssetBytes    = 2 * 1024 * 1024 // 2 MiB
	maxColorIconAssetBytes = 256 * 1024      // 256 KiB, the index builder's cap for the same file
	maxColdAssetTgzSize    = 64 * 1024 * 1024
)

// assetMarkerContent names the files an extraction looks for. A marker naming another set does
// not count as extracted: one written before color-icon.svg was extracted (it reads "ok") makes
// the next request or sync extract that tarball again, so the new file reaches it.
var assetMarkerContent = []byte(assetIconFile + "\n" + assetReadmeFile + "\n" + assetColorIconFile + "\n")

// AssetDir returns the 2-level hex-sharded on-disk directory (<assetsDir>/<b0>/<b1>/<key>)
// for display assets extracted from an integrity-verified tarball.
func AssetDir(assetsDir, key string) (string, error) {
	if !blobKeyRe.MatchString(key) {
		return "", fmt.Errorf("invalid blob key %q", key)
	}
	prefix, err := base64.RawURLEncoding.DecodeString(key[:4])
	if err != nil || len(prefix) < 2 {
		return "", fmt.Errorf("invalid blob key %q", key)
	}
	return filepath.Join(assetsDir, hex.EncodeToString(prefix[:1]), hex.EncodeToString(prefix[1:2]), key), nil
}

// AssetFilePath returns the filesystem path for an allowlisted asset file ("icon.svg", "README.md"
// or "color-icon.svg").
func AssetFilePath(assetsDir, key, filename string) (string, error) {
	switch filename {
	case assetIconFile, assetReadmeFile, assetColorIconFile:
	default:
		return "", fmt.Errorf("unsupported asset filename %q", filename)
	}
	dir, err := AssetDir(assetsDir, key)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, filename), nil
}

// IsAssetsExtracted reports whether assets have already been extracted for a verified blob key
// by an extraction that looked for every file extracted now (see assetMarkerContent).
func IsAssetsExtracted(assetsDir, key string) bool {
	dir, err := AssetDir(assetsDir, key)
	if err != nil {
		return false
	}
	marker, err := os.ReadFile(filepath.Join(dir, assetMarkerFile))
	return err == nil && bytes.Equal(marker, assetMarkerContent)
}

// ExtractVerifiedTarballAssets reads an already SHA-512-verified .tgz file and atomically
// extracts package-root icon.svg, README.md and color-icon.svg into <assetsDir>/<b0>/<b1>/<key>/.
func ExtractVerifiedTarballAssets(tgzPath, assetsDir, key string) error {
	if assetsDir == "" {
		return nil
	}
	destDir, err := AssetDir(assetsDir, key)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return err
	}

	f, err := os.Open(tgzPath)
	if err != nil {
		return err
	}
	defer f.Close()

	gz, err := gzip.NewReader(f)
	if err != nil {
		return fmt.Errorf("open gzip tarball: %w", err)
	}
	defer gz.Close()

	tr := tar.NewReader(gz)
	found := map[string]bool{}
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fmt.Errorf("read tar entry: %w", err)
		}
		if hdr.Typeflag != tar.TypeReg && hdr.Typeflag != tar.TypeRegA {
			continue
		}
		clean := path.Clean(strings.TrimPrefix(hdr.Name, "./"))
		var targetName string
		var maxBytes int64
		switch clean {
		case "package/" + assetIconFile:
			targetName = assetIconFile
			maxBytes = maxIconAssetBytes
		case "package/" + assetReadmeFile:
			targetName = assetReadmeFile
			maxBytes = maxReadmeAssetBytes
		case "package/" + assetColorIconFile:
			targetName = assetColorIconFile
			maxBytes = maxColorIconAssetBytes
		default:
			continue
		}
		if found[targetName] {
			continue
		}
		if hdr.Size < 0 || hdr.Size > maxBytes {
			continue
		}
		data, err := io.ReadAll(io.LimitReader(tr, maxBytes+1))
		if err != nil {
			return fmt.Errorf("read %s from tarball: %w", targetName, err)
		}
		if int64(len(data)) > maxBytes {
			continue
		}
		if err := writeAtomicFile(filepath.Join(destDir, targetName), data, 0o644); err != nil {
			return err
		}
		found[targetName] = true
		if found[assetIconFile] && found[assetReadmeFile] && found[assetColorIconFile] {
			break
		}
	}

	return writeAtomicFile(filepath.Join(destDir, assetMarkerFile), assetMarkerContent, 0o644)
}

// EnsureAssetsFromHotBlob extracts display assets from an existing hot blob if not yet extracted.
func EnsureAssetsFromHotBlob(blobsDir, assetsDir, key string) error {
	if assetsDir == "" || IsAssetsExtracted(assetsDir, key) {
		return nil
	}
	tgzPath, err := HotBlobPath(blobsDir, key)
	if err != nil {
		return err
	}
	st, err := os.Stat(tgzPath)
	if err != nil || !st.Mode().IsRegular() {
		return os.ErrNotExist
	}
	return ExtractVerifiedTarballAssets(tgzPath, assetsDir, key)
}

func writeAtomicFile(finalPath string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(finalPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".asset-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := f.Name()
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	return commitStagedFile(f, tmpPath, finalPath, perm)
}

func assetETag(data []byte) string {
	sum := sha256.Sum256(data)
	return `"` + hex.EncodeToString(sum[:16]) + `"`
}

func pruneOrphanAssetDirs(assetsDir string, keepKeys map[string]AllowedBlob) {
	if assetsDir == "" {
		return
	}
	root := filepath.Clean(assetsDir)
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || !d.IsDir() || p == root {
			return nil
		}
		if blobKeyRe.MatchString(d.Name()) {
			if _, ok := keepKeys[d.Name()]; !ok {
				if os.RemoveAll(p) == nil {
					pruneEmptyShardDirs(root, filepath.Dir(p))
				}
			}
			return filepath.SkipDir
		}
		return nil
	})
}
