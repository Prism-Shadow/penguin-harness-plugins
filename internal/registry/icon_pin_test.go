package registry

import (
	jsonv2 "encoding/json/v2"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

// The mark (`icon.svg`) carries its pin and its tint hint the way the colour icon carries its
// pin: the served index points `icon` at this server and passes `iconIntegrity` and `iconTint`
// through unchanged, since the asset route serves the same file from the verified tarball.

const markSVG = `<svg xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor"><path d="M4 4h16"/></svg>`

func markIndex(integrity, iconIntegrity, channelURL string) string {
	return fmt.Sprintf(`[{
		"name":"@acme/demo","version":"1.0.0","description":"demo","authors":["a"],"license":"MIT",
		"icon":"https://prism-shadow.github.io/penguin-harness-plugins/assets/@acme/demo/1.0.0/icon.svg",
		"iconIntegrity":%q,"iconTint":true,
		"integrity":%q,"channels":[{"kind":"github","url":%q}]
	}]`, iconIntegrity, integrity, channelURL)
}

func TestServer_Mark_PinAndTintCarriedThroughAndServedFromVerifiedTarball(t *testing.T) {
	tgz := buildTarGz(t, map[string]string{
		"package/package.json": `{"name":"@acme/demo","version":"1.0.0"}`,
		"package/icon.svg":     markSVG,
	})
	integ, _ := makeBlobFixture(tgz)
	pin := sriOf([]byte(markSVG))
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(tgz)
	}))
	defer upstream.Close()

	cfg := colorIconTestConfig(t)
	ts := serveColorIconIndex(t, cfg, markIndex(integ, pin, upstream.URL+"/demo-1.0.0.tgz"))

	resp, body := getBody(t, ts.URL+"/index/v1/index.json")
	var rows []map[string]any
	if err := jsonv2.Unmarshal(body, &rows); err != nil || resp.StatusCode != http.StatusOK || len(rows) != 1 {
		t.Fatalf("index v1 status=%d rows=%d err=%v", resp.StatusCode, len(rows), err)
	}
	if got := rows[0]["icon"]; got != "https://plugins.penguin.ooo/assets/@acme/demo/1.0.0/icon.svg" {
		t.Fatalf("unexpected rewritten icon=%v", got)
	}
	if got := rows[0]["iconIntegrity"]; got != pin {
		t.Fatalf("iconIntegrity=%v, want it carried through as %s", got, pin)
	}
	if got := rows[0]["iconTint"]; got != true {
		t.Fatalf("iconTint=%v, want it carried through as true", got)
	}

	resp, body = getBody(t, ts.URL+"/index/v2/meta/@acme/demo.json")
	var meta map[string]any
	if err := jsonv2.Unmarshal(body, &meta); err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("v2 meta status=%d err=%v", resp.StatusCode, err)
	}
	if meta["icon"] != rows[0]["icon"] || meta["iconIntegrity"] != pin || meta["iconTint"] != true {
		t.Fatalf("v2 meta mark mismatch: icon=%v iconIntegrity=%v iconTint=%v", meta["icon"], meta["iconIntegrity"], meta["iconTint"])
	}

	resp, body = getBody(t, ts.URL+"/assets/@acme/demo/1.0.0/icon.svg")
	if resp.StatusCode != http.StatusOK || string(body) != markSVG {
		t.Fatalf("icon status=%d body=%q", resp.StatusCode, string(body))
	}
	if sriOf(body) != pin {
		t.Fatalf("served bytes hash to %s, the index pins %s", sriOf(body), pin)
	}
}
