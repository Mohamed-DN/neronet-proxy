package door

import (
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"html"
	"net/http"
)

// The page that a link leads to. What follows the # in an address never leaves the browser by itself, so no log on the way
// has it. This page takes it out of the address, sends it to the door once, and goes on to the program.
const (
	linkScript = `(() => {
  const secret = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  const show = (what) => { for (const e of document.querySelectorAll('[data-when]')) e.hidden = e.dataset.when !== what; };
  if (!secret) return show('gone');
  fetch(location.pathname, { method: 'POST', body: secret, cache: 'no-store', redirect: 'error', headers: { 'Content-Type': 'text/plain' } })
    .then((a) => a.status === 204 ? location.replace('/') : show({ 403: 'gone', 409: 'full' }[a.status] || 'again'), () => show('again'));
})();`
	linkStyle = `:root{color-scheme:light dark}body{font:1.1rem/1.5 system-ui,sans-serif;max-width:34rem;margin:18vh auto;padding:0 1.5rem}`
)

var linkPolicy = fmt.Sprintf("default-src 'none'; script-src '%s'; style-src '%s'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
	hashOf(linkScript), hashOf(linkStyle))

func hashOf(text string) string {
	sum := sha256.Sum256([]byte(text))
	return "sha256-" + base64.StdEncoding.EncodeToString(sum[:])
}

func showLinkPage(w http.ResponseWriter, r *http.Request) {
	lang := langOf(r)
	private(w.Header(), lang, linkPolicy)
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = fmt.Fprintf(w, `<!doctype html><html lang="%s"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta name="robots" content="noindex,nofollow"><title>NeroNet</title><style>%s</style>
`, lang, linkStyle)
	for _, part := range []struct {
		when string
		what words
	}{{"now", saysOpening}, {"gone", saysNoLink}, {"full", saysFull}, {"again", saysAgain}} {
		hidden, text := " hidden", part.what.in(lang)
		if part.when == "now" {
			hidden = ""
		}
		_, _ = fmt.Fprintf(w, "<main data-when=\"%s\"%s><h1>%s</h1><p>%s</p></main>\n", part.when, hidden, html.EscapeString(text[0]), html.EscapeString(text[1]))
	}
	script := saysScript.in(lang)
	_, _ = fmt.Fprintf(w, "<noscript><p>%s</p></noscript><script>%s</script></html>\n", html.EscapeString(script[1]), linkScript)
}
