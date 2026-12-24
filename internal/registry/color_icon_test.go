package registry

import (
	"crypto/sha512"
	jsonv2 "encoding/json/v2"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A package's full-colour icon (`color-icon.svg` at its root) flows through the registry the way
// its mono icon does: extracted from the integrity-verified tarball, served from the allowlisted
// asset route, and listed with its URL rewritten onto this server. Its `colorIconIntegrity` pins
// the bytes, which are the same file, so it is carried through unchanged.

const colorIconSVG = `<svg xmlns="http://www.w3.org/2000/svg"><rect width="64" height="64" fill="#f4a"/></svg>`

// A channel this server never needs to fetch: the tarball is already in the hot cache.
const unfetchedChannelURL = "https://github.com/acme/demo/releases/download/v1/demo-1.0.0.tgz"

func sriOf(data []byte) string { return IntegrityFromDigest(sha512.Sum512(data)) }

// svgOfSize answers an SVG document of exactly n bytes.
func svgOfSize(n int) string {
	return "<svg>" + strings.Repeat(" ", n-len("<svg></svg>")) + "</svg>"
}

// colorIconIndex is one index row as the Pages build publishes it for a package with both icons.
func colorIconIndex(integrity, colorIconIntegrity, channelURL string) string {
	return fmt.Sprintf(`[{
		"name":"@acme/demo","version":"1.0.0","description":"demo","authors":["a"],"license":"MIT",
		"icon":"https://prism-shadow.github.io/penguin-harness-plugins/assets/@acme/demo/1.0.0/icon.svg",
		"colorIcon":"https://prism-shadow.github.io/penguin-harness-plugins/assets/@acme/demo/1.0.0/color-icon.svg",
		"colorIconIntegrity":%q,
		"integrity":%q,"channels":[{"kind":"github","url":%q}]
	}]`, colorIconIntegrity, integrity, channelURL)
}

func colorIconTestConfig(t *testing.T) Config {
	t.Helper()
	cfg := DefaultConfig()
	cfg.DataDir = t.TempDir()
	cfg.PublicBaseURL = "https://plugins.penguin.ooo/"
	cfg.AllowLoopbackUpstream = true
	cfg.Normalize()
	if err := cfg.Validate(); err != nil {
		t.Fatalf("config validate failed: %v", err)
	}
	return cfg
}

func serveColorIconIndex(t *testing.T, cfg Config, rawIdx string) *httptest.Server {
	t.Helper()
	snap, err := BuildSnapshotWithBase([]byte(rawIdx), true, cfg.PublicBaseURL)
	if err != nil {
		t.Fatal(err)
	}
	store := &Store{}
	store.Set(snap)
	ts := httptest.NewServer(NewServer(cfg, store, slog.New(slog.NewTextHandler(io.Discard, nil))))
	t.Cleanup(ts.Close)
	return ts
}

// putHotBlob places a tarball in the hot cache, as a sync that warmed it would have.
func putHotBlob(t *testing.T, cfg Config, key string, tgz []byte) {
	t.Helper()
	p, err := HotBlobPath(cfg.BlobsDir, key)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, tgz, 0o644); err != nil {
		t.Fatal(err)
	}
}

func getBody(t *testing.T, url string) (*http.Response, []byte) {
	t.Helper()
	resp, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp, body
}

func TestServer_ColorIcon_RewrittenPinnedAndServedFromVerifiedTarball(t *testing.T) {
	tgz := buildTarGz(t, map[string]string{
		"package/package.json":   `{"name":"@acme/demo","version":"1.0.0"}`,
		"package/icon.svg":       `<svg></svg>`,
		"package/color-icon.svg": colorIconSVG,
	})
	integ, _ := makeBlobFixture(tgz)
	colorIntegrity := sriOf([]byte(colorIconSVG))
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(tgz)
	}))
	defer upstream.Close()

	cfg := colorIconTestConfig(t)
	ts := serveColorIconIndex(t, cfg, colorIconIndex(integ, colorIntegrity, upstream.URL+"/demo-1.0.0.tgz"))

	// 1. The served index points colorIcon at this server and carries its pin unchanged, under
	//    the wire names a harness reads.
	resp, body := getBody(t, ts.URL+"/index/v1/index.json")
	var rows []map[string]any
	if err := jsonv2.Unmarshal(body, &rows); err != nil || resp.StatusCode != http.StatusOK || len(rows) != 1 {
		t.Fatalf("index v1 status=%d rows=%d err=%v", resp.StatusCode, len(rows), err)
	}
	if got := rows[0]["colorIcon"]; got != "https://plugins.penguin.ooo/assets/@acme/demo/1.0.0/color-icon.svg" {
		t.Fatalf("unexpected rewritten colorIcon=%v", got)
	}
	if got := rows[0]["colorIconIntegrity"]; got != colorIntegrity {
		t.Fatalf("colorIconIntegrity=%v, want it carried through as %s", got, colorIntegrity)
	}
	if got := rows[0]["integrity"]; got != integ {
		t.Fatalf("integrity mutated: %v", got)
	}

	// 2. The v2 meta document lists the same colour icon and pin.
	resp, body = getBody(t, ts.URL+"/index/v2/meta/@acme/demo.json")
	var meta map[string]any
	if err := jsonv2.Unmarshal(body, &meta); err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("v2 meta status=%d err=%v", resp.StatusCode, err)
	}
	if meta["colorIcon"] != rows[0]["colorIcon"] || meta["colorIconIntegrity"] != colorIntegrity {
		t.Fatalf("v2 meta colour icon mismatch: colorIcon=%v colorIconIntegrity=%v", meta["colorIcon"], meta["colorIconIntegrity"])
	}

	// 3. The asset route serves the file extracted from the verified tarball: exactly the bytes
	//    the pin names, with the icon's safe headers.
	resp, body = getBody(t, ts.URL+"/assets/@acme/demo/1.0.0/color-icon.svg")
	if resp.StatusCode != http.StatusOK || string(body) != colorIconSVG {
		t.Fatalf("color-icon status=%d body=%q", resp.StatusCode, string(body))
	}
	if sriOf(body) != colorIntegrity {
		t.Fatalf("served bytes hash to %s, the index pins %s", sriOf(body), colorIntegrity)
	}
	if !strings.HasPrefix(resp.Header.Get("Content-Type"), "image/svg+xml") ||
		resp.Header.Get("X-Content-Type-Options") != "nosniff" ||
		!strings.Contains(resp.Header.Get("Content-Security-Policy"), "sandbox") {
		t.Fatalf("color-icon headers missing security posture: ct=%q nosniff=%q csp=%q",
			resp.Header.Get("Content-Type"), resp.Header.Get("X-Content-Type-Options"), resp.Header.Get("Content-Security-Policy"))
	}
}

func TestServer_ColorIcon_ServedUpTo256KiB(t *testing.T) {
	for _, tc := range []struct {
		name   string
		size   int
		status int
	}{
		{"at the cap", 256 * 1024, http.StatusOK},
		{"one byte over", 256*1024 + 1, http.StatusNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			colorIcon := svgOfSize(tc.size)
			tgz := buildTarGz(t, map[string]string{
				"package/icon.svg":       `<svg></svg>`,
				"package/color-icon.svg": colorIcon,
			})
			integ, key := makeBlobFixture(tgz)
			cfg := colorIconTestConfig(t)
			putHotBlob(t, cfg, key, tgz)
			ts := serveColorIconIndex(t, cfg, colorIconIndex(integ, sriOf([]byte(colorIcon)), unfetchedChannelURL))

			resp, body := getBody(t, ts.URL+"/assets/@acme/demo/1.0.0/color-icon.svg")
			if resp.StatusCode != tc.status {
				t.Fatalf("color-icon of %d bytes: status=%d want %d", tc.size, resp.StatusCode, tc.status)
			}
			if tc.status == http.StatusOK && string(body) != colorIcon {
				t.Fatalf("color-icon of %d bytes served %d bytes", tc.size, len(body))
			}
			// The rest of the package is unaffected either way.
			resp, body = getBody(t, ts.URL+"/assets/@acme/demo/1.0.0/icon.svg")
			if resp.StatusCode != http.StatusOK || string(body) != `<svg></svg>` {
				t.Fatalf("icon status=%d body=%q", resp.StatusCode, string(body))
			}
		})
	}
}

func TestServer_ColorIcon_ReachesAssetsExtractedBeforeIt(t *testing.T) {
	tgz := buildTarGz(t, map[string]string{
		"package/icon.svg":       `<svg></svg>`,
		"package/color-icon.svg": colorIconSVG,
	})
	integ, key := makeBlobFixture(tgz)
	cfg := colorIconTestConfig(t)
	putHotBlob(t, cfg, key, tgz)

	// What a server from before colour icons left for this tarball: icon.svg and its marker.
	dir, err := AssetDir(cfg.AssetsDir, key)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "icon.svg"), []byte(`<svg></svg>`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".extracted"), []byte("ok\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	ts := serveColorIconIndex(t, cfg, colorIconIndex(integ, sriOf([]byte(colorIconSVG)), unfetchedChannelURL))
	resp, body := getBody(t, ts.URL+"/assets/@acme/demo/1.0.0/color-icon.svg")
	if resp.StatusCode != http.StatusOK || string(body) != colorIconSVG {
		t.Fatalf("color-icon after upgrade: status=%d body=%q", resp.StatusCode, string(body))
	}
	if !IsAssetsExtracted(cfg.AssetsDir, key) {
		t.Fatal("the re-extraction must be recorded so the next request reads from disk")
	}
}
