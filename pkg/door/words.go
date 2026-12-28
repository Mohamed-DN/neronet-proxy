package door

import (
	"fmt"
	"html"
	"net/http"
	"strings"
)

// words are what somebody reads when a page does not open: what happened and what to do, in English and Italian.
type words struct{ en, it [2]string }

var (
	saysSilent = words{
		en: [2]string{"Application unavailable", "The application is off or still starting. Try again in a minute. If the problem continues, contact your administrator."},
		it: [2]string{"Applicazione non raggiungibile", "L'applicazione è spenta o si sta avviando. Riprova tra un minuto. Se il problema continua, contatta l'amministratore."},
	}
	saysKey = words{
		en: [2]string{"Application blocked for security", "The application's certificate hasn't been accepted yet. An administrator must verify it in NeroNet."},
		it: [2]string{"Applicazione bloccata per sicurezza", "Il certificato dell'applicazione non è ancora stato accettato. Un amministratore deve verificarlo in NeroNet."},
	}
	saysNeighbour = words{
		en: [2]string{"Request blocked", "Another site tried to change something here. If you meant to do this, open the application directly and do it there."},
		it: [2]string{"Richiesta bloccata", "Un altro sito ha tentato di modificare dati qui. Se l'operazione era voluta, apri direttamente l'applicazione e ripetila."},
	}
	saysElsewhere = words{
		en: [2]string{"Connection not valid for this application", "Reload the page."},
		it: [2]string{"Connessione non valida per questa applicazione", "Ricarica la pagina."},
	}
	saysUnusable = words{
		en: [2]string{"Request type not supported", "Open the page in a browser."},
		it: [2]string{"Tipo di richiesta non supportato", "Apri la pagina in un browser."},
	}
	saysOpening = words{
		en: [2]string{"Opening", "Please wait…"},
		it: [2]string{"Apertura in corso", "Attendi…"},
	}
	saysNoLink = words{
		en: [2]string{"Link expired or incomplete", "Open the full link you received. If it has expired, ask the sender for a new one."},
		it: [2]string{"Link scaduto o incompleto", "Apri il link completo che hai ricevuto. Se è scaduto, chiedine uno nuovo a chi te l'ha inviato."},
	}
	saysFull = words{
		en: [2]string{"Browser limit reached", "A link can be used on three browsers. Use one of them, or ask the sender for a new link."},
		it: [2]string{"Limite di browser raggiunto", "Un link può essere usato su tre browser. Usa uno di quelli, o chiedi un nuovo link a chi te l'ha inviato."},
	}
	saysAgain = words{
		en: [2]string{"Couldn't open the link", "Try again in a minute."},
		it: [2]string{"Impossibile aprire il link", "Riprova tra un minuto."},
	}
	saysScript = words{
		en: [2]string{"", "This page requires JavaScript. Turn it on and open the link again."},
		it: [2]string{"", "JavaScript è necessario per questa pagina. Attivalo e apri di nuovo il link."},
	}
)

func (w words) in(lang string) [2]string {
	if lang == "it" {
		return w.it
	}
	return w.en
}

// langOf is the language to answer in.
func langOf(r *http.Request) string {
	if first, _, _ := strings.Cut(r.Header.Get("Accept-Language"), ","); strings.HasPrefix(strings.ToLower(strings.TrimSpace(first)), "it") {
		return "it"
	}
	return "en"
}

// private are the headers of a page of the door itself: nothing keeps it, finds it or shows it inside another.
func private(h http.Header, lang, policy string) {
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Language", lang)
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Robots-Tag", "noindex, nofollow")
	h.Set("Content-Security-Policy", policy)
}

func say(w http.ResponseWriter, r *http.Request, status int, what words) {
	lang := langOf(r)
	text := what.in(lang)
	private(w.Header(), lang, "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
	w.WriteHeader(status)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = fmt.Fprintf(w, `<!doctype html><html lang="%s"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>%s</title><style>:root{color-scheme:light dark}body{font:1.1rem/1.5 system-ui,sans-serif;max-width:34rem;margin:18vh auto;padding:0 1.5rem}</style>
<h1>%s</h1><p>%s</p></html>
`, lang, html.EscapeString(text[0]), html.EscapeString(text[0]), html.EscapeString(text[1]))
}
