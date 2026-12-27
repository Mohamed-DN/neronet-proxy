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
		en: [2]string{"This page does not answer", "The program that has it is off, or still starting. Try again in a minute; if it stays like this, tell whoever runs the network."},
		it: [2]string{"Questa pagina non risponde", "Il programma che la contiene è spento o si sta ancora avviando. Riprova tra un minuto; se resta così, avvisa chi gestisce la rete."},
	}
	saysKey = words{
		en: [2]string{"This page is closed for safety", "The program behind it shows a key that nobody has accepted yet. An administrator of the network has to look at it in NeroNet and accept it."},
		it: [2]string{"Questa pagina è chiusa per sicurezza", "Il programma dietro mostra una chiave che nessuno ha ancora accettato. Un amministratore della rete deve guardarla in NeroNet e accettarla."},
	}
	saysNeighbour = words{
		en: [2]string{"Another page tried to change something here", "NeroNet stopped it. If you wanted this, open the page by its own name and do it there."},
		it: [2]string{"Un'altra pagina ha provato a cambiare qualcosa qui", "NeroNet l'ha fermata. Se lo volevi tu, apri la pagina con il suo nome e fallo da lì."},
	}
	saysElsewhere = words{
		en: [2]string{"This connection is for another page", "Open the page again."},
		it: [2]string{"Questo collegamento è per un'altra pagina", "Apri di nuovo la pagina."},
	}
	saysUnusable = words{
		en: [2]string{"The door does not know this kind of request", "Open the page in a browser."},
		it: [2]string{"La porta non conosce questo tipo di richiesta", "Apri la pagina in un browser."},
	}
	saysOpening = words{
		en: [2]string{"Opening", "One moment."},
		it: [2]string{"Sto aprendo", "Un momento."},
	}
	saysNoLink = words{
		en: [2]string{"This link has ended or is missing", "Open the whole link you were sent. If it does not open any more, ask whoever sent it for a new one."},
		it: [2]string{"Questo link è scaduto o manca", "Apri per intero il link che hai ricevuto. Se non si apre più, chiedine uno nuovo a chi te l'ha mandato."},
	}
	saysFull = words{
		en: [2]string{"This link is already in use on other browsers", "A link opens on three browsers. Use one of those, or ask whoever sent it for a new one."},
		it: [2]string{"Questo link è già in uso su altri browser", "Un link si apre su tre browser. Usa uno di quelli, o chiedine uno nuovo a chi te l'ha mandato."},
	}
	saysAgain = words{
		en: [2]string{"That did not work", "Open the link again in a minute."},
		it: [2]string{"Non ha funzionato", "Apri di nuovo il link tra un minuto."},
	}
	saysScript = words{
		en: [2]string{"", "This page needs JavaScript. Turn it on and open the link again."},
		it: [2]string{"", "Questa pagina ha bisogno di JavaScript. Attivalo e apri di nuovo il link."},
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
