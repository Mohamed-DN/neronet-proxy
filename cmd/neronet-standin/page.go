package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"html/template"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	cookieName = "__Host-standin"
	css        = `:root{color-scheme:light dark;--bg:#fff;--ink:#14161a;--soft:#55605f;--teal:#0b5d63;--on:#fff;--field:#e9f0ef;--line:#c3cecc;--bad:#9a4b32}
@media(prefers-color-scheme:dark){:root{--bg:#0f1617;--ink:#e6ebea;--soft:#a3b0ae;--teal:#7fc0c2;--on:#0f1617;--field:#172123;--line:#3b494a;--bad:#e0a088}}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:17px/1.5 system-ui,sans-serif}
main{max-width:640px;margin:0 auto;padding:32px 16px 64px}
h1,h2{font-weight:600;line-height:1.2;overflow-wrap:anywhere}h1{font-size:28px;margin:0 0 12px}h2{font-size:20px;margin:36px 0 4px}
p{margin:0 0 16px}.soft{color:var(--soft);font-size:15px}
ul{list-style:none;margin:0;padding:0}li{display:flex;gap:16px;align-items:center;justify-content:space-between;padding:10px 0;border-bottom:1px solid var(--line);min-height:64px}
li span{overflow-wrap:anywhere}li small{display:block;color:var(--soft);font-size:15px}
ul.names{margin:0 0 16px}ul.names li{min-height:0;padding:8px 0}
label{display:block;font-weight:600;margin-bottom:6px}
input{width:100%;min-height:48px;padding:10px 12px;font:inherit;color:inherit;background:var(--field);border:1px solid var(--line);border-radius:8px;margin-bottom:8px}
button,a.button{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:8px 18px;font:inherit;font-weight:600;border:1px solid var(--teal);border-radius:8px;background:none;color:var(--teal);text-decoration:none;cursor:pointer;white-space:nowrap}
button.main{background:var(--teal);color:var(--on)}button.bad{background:var(--bad);border-color:var(--bad);color:var(--on)}
:focus-visible{outline:3px solid var(--teal);outline-offset:2px}
.note{background:var(--field);border-radius:8px;padding:12px 16px}.state{color:var(--bad);font-weight:600;white-space:nowrap}
.row{display:flex;flex-wrap:wrap;gap:12px;margin-top:24px}.end{margin-top:40px}`
)

var contentPolicy = func() string {
	sum := sha256.Sum256([]byte(css))
	return "default-src 'none'; style-src 'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) + "'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
}()

// words are the texts of the page in one language.
type words struct {
	Lang, Title, Nothing                                  string
	SignIn, Code, CodeHint, SignOut                       string
	Lead, Devices, Users, NoDevices, NoUsers, NoUser, You string
	Block, Blocked, Cancel, Done                          string
	DeviceEffect, UserEffect, UserDevices, OnlyHome       string
	WrongCode, TooMany, SessionOver, NotDone, Foreign     string
	question                                              func(name string) string
	session, age                                          func(minutes int) string
}

var italian = &words{
	Lang: "it", Title: "Modalità sopravvivenza", Nothing: "Pagina non trovata.",
	SignIn: "Accedi", Code: "Codice di blocco", CodeHint: "Uno dei codici generati in NeroNet, in Modalità sopravvivenza. Ogni codice vale una volta.", SignOut: "Esci",
	Lead:    "Il server principale non risponde. Qui puoi solo bloccare: per sbloccare o aggiungere serve il server principale.",
	Devices: "Dispositivi", Users: "Utenti", NoDevices: "Nessun dispositivo", NoUsers: "Nessun utente", NoUser: "Nessun utente", You: "Il tuo account",
	Block: "Blocca", Blocked: "Bloccato", Cancel: "Annulla", Done: "Blocco attivo. I dispositivi in rete lo ricevono entro pochi minuti.",
	DeviceEffect: "Il dispositivo esce dalla rete.", UserEffect: "L'utente viene disconnesso e non può più accedere.", UserDevices: "Escono dalla rete anche:", OnlyHome: "Si sblocca solo dal server principale.",
	WrongCode: "Accesso non riuscito. Controlla il codice o usane un altro: ogni codice vale una volta.", TooMany: "Troppi tentativi. Riprova tra 15 minuti.",
	SessionOver: "Sessione scaduta. Accedi con un altro codice.", NotDone: "Impossibile completare l'operazione. Riprova.", Foreign: "Richiesta rifiutata. Apri la pagina e riprova.",
	question: func(name string) string { return "Bloccare «" + name + "»?" },
	session:  func(m int) string { return "Sessione: ancora " + count(m, "minuto", "minuti") + "." },
	age: func(m int) string {
		return "Dati del server principale: " + ago(m, "minuto", "minuti", "ora", "ore", "giorno", "giorni") + " fa."
	},
}

var english = &words{
	Lang: "en", Title: "Survival mode", Nothing: "Page not found.",
	SignIn: "Sign in", Code: "Blocking code", CodeHint: "One of the codes generated in NeroNet, under Survival mode. Each code works once.", SignOut: "Sign out",
	Lead:    "The primary server isn't responding. You can only block here. To unblock or add something, you need the primary server.",
	Devices: "Devices", Users: "Users", NoDevices: "No devices", NoUsers: "No users", NoUser: "No user", You: "Your account",
	Block: "Block", Blocked: "Blocked", Cancel: "Cancel", Done: "The block is active. Devices on the network receive it within a few minutes.",
	DeviceEffect: "The device leaves the network.", UserEffect: "The user is signed out and can't sign in again.", UserDevices: "These leave the network too:", OnlyHome: "Can be unblocked only on the primary server.",
	WrongCode: "Couldn't sign in. Check the code or use another one. Each code works once.", TooMany: "Too many attempts. Try again in 15 minutes.",
	SessionOver: "Your session has ended. Sign in with another code.", NotDone: "Couldn't finish. Try again.", Foreign: "Request refused. Open the page and try again.",
	question: func(name string) string { return "Block \"" + name + "\"?" },
	session:  func(m int) string { return "Session: " + count(m, "minute", "minutes") + " left." },
	age: func(m int) string {
		return "Data from the primary server: " + ago(m, "minute", "minutes", "hour", "hours", "day", "days") + " ago."
	},
}

func count(n int, one, more string) string {
	if n == 1 {
		return "1 " + one
	}
	return strconv.Itoa(n) + " " + more
}

func ago(minutes int, w ...string) string {
	switch {
	case minutes < 60:
		return count(minutes, w[0], w[1])
	case minutes < 48*60:
		return count(minutes/60, w[2], w[3])
	}
	return count(minutes/(24*60), w[4], w[5])
}

// wordsFor picks Italian or English, whichever the browser wants more.
func wordsFor(r *http.Request) *words {
	best, chosen := 0.0, english
	for part := range strings.SplitSeq(r.Header.Get("Accept-Language"), ",") {
		tag, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		weight := 1.0
		if q, ok := strings.CutPrefix(strings.TrimSpace(params), "q="); ok {
			weight, _ = strconv.ParseFloat(q, 64)
		}
		language, _, _ := strings.Cut(strings.ToLower(tag), "-")
		if w := map[string]*words{"it": italian, "en": english}[language]; w != nil && weight > best {
			best, chosen = weight, w
		}
	}
	return chosen
}

var pageTemplate = template.Must(template.New("page").Parse(`{{define "top"}}<!DOCTYPE html>
<html lang="{{.W.Lang}}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>{{.Heading}}</title>{{.Style}}</head><body><main>{{end}}
{{define "bottom"}}</main></body></html>
{{end}}
{{define "nothing"}}{{template "top" .}}<p>{{.W.Nothing}}</p>{{template "bottom"}}{{end}}
{{define "sign-in"}}{{template "top" .}}<h1>{{.W.Title}}</h1>
{{with .Note}}<p class="note" role="alert">{{.}}</p>{{end}}
<form method="post" action="/sign-in"><label for="code">{{.W.Code}}</label>
<input id="code" name="code" required autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="80" aria-describedby="hint" autofocus>
<p class="soft" id="hint">{{.W.CodeHint}}</p><button class="main">{{.W.SignIn}}</button></form>{{template "bottom"}}{{end}}
{{define "row"}}<li><span>{{.Name}}{{with .Small}}<small>{{.}}</small>{{end}}</span>
{{- if .Closed}}<span class="state">{{.W.Blocked}}</span>{{else if not .Self}}<a class="button" href="{{.Link}}" aria-label="{{.W.Block}} {{.Name}}">{{.W.Block}}</a>{{end}}</li>
{{end}}
{{define "overview"}}{{template "top" .}}<h1>{{.W.Title}}</h1>
{{with .Note}}<p class="note" role="status">{{.}}</p>{{end}}
<p>{{.W.Lead}}</p><p class="soft">{{.Age}}<br>{{.Session}}</p>
<h2>{{.W.Devices}}</h2><ul>{{range .Devices}}{{template "row" .}}{{else}}<li>{{.W.NoDevices}}</li>{{end}}</ul>
<h2>{{.W.Users}}</h2><ul>{{range .Persons}}{{template "row" .}}{{else}}<li>{{.W.NoUsers}}</li>{{end}}</ul>
<form class="end" method="post" action="/sign-out"><input type="hidden" name="form" value="{{.Form}}"><button>{{.W.SignOut}}</button></form>{{template "bottom"}}{{end}}
{{define "ask"}}{{template "top" .}}<h1>{{.Heading}}</h1>
{{if eq .Target.Kind "person"}}<p>{{.W.UserEffect}}</p>{{if .Target.Devices}}<p>{{.W.UserDevices}}</p><ul class="names">{{range .Target.Devices}}<li>{{.}}</li>{{end}}</ul>{{end}}
{{else}}<p>{{.W.DeviceEffect}}</p>{{end}}<p>{{.W.OnlyHome}}</p>
<form method="post" action="/block"><input type="hidden" name="form" value="{{.Form}}"><input type="hidden" name="kind" value="{{.Target.Kind}}"><input type="hidden" name="id" value="{{.Target.ID}}">
<div class="row"><a class="button" href="/">{{.W.Cancel}}</a><button class="bad">{{.W.Block}}</button></div></form>{{template "bottom"}}{{end}}`))

type view struct {
	W                  *words
	Style              template.HTML
	Heading, Note      string
	Age, Session, Form string
	Devices, Persons   []rowView
	Target             *target
}

type rowView struct {
	W                 *words
	Name, Small, Link string
	Closed, Self      bool
}

func show(w http.ResponseWriter, status int, name string, v view) {
	v.Style = template.HTML("<style>" + css + "</style>")
	if v.Heading == "" && name != "nothing" {
		v.Heading = v.W.Title
	}
	var out bytes.Buffer
	if err := pageTemplate.ExecuteTemplate(&out, name, v); err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(out.Bytes())
}

// pages is the page for people. Without a grant for them every address says that nothing is here.
func (a *api) pages() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", a.showOverview)
	mux.HandleFunc("POST /sign-in", a.postSignIn)
	mux.HandleFunc("POST /sign-out", a.postSignOut)
	mux.HandleFunc("GET /block", a.showAsk)
	mux.HandleFunc("POST /block", a.postBlock)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		show(w, http.StatusNotFound, "nothing", view{W: wordsFor(r)})
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", contentPolicy)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "same-origin")
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		h.Set("Strict-Transport-Security", "max-age=31536000")
		h.Set("Cache-Control", "no-store")
		h.Set("Vary", "Accept-Language")
		if !a.pageOpen() {
			show(w, http.StatusNotFound, "nothing", view{W: wordsFor(r)})
			return
		}
		if r.Method == http.MethodPost {
			if !fromOwnPage(r) {
				show(w, http.StatusForbidden, "sign-in", view{W: wordsFor(r), Note: wordsFor(r).Foreign})
				return
			}
			r.Body = http.MaxBytesReader(w, r.Body, smallBody)
			if r.ParseForm() != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
		}
		mux.ServeHTTP(w, r)
	})
}

// fromOwnPage refuses a form that another site sends. A browser always says one of the two.
func fromOwnPage(r *http.Request) bool {
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" {
		return false
	}
	origin, err := url.Parse(r.Header.Get("Origin"))
	return err == nil && origin.Scheme == "https" && origin.Host != "" && origin.Host == r.Host
}

func tokenOf(r *http.Request) string {
	c, err := r.Cookie(cookieName)
	if err != nil {
		return ""
	}
	return c.Value
}

func setToken(w http.ResponseWriter, token string) {
	c := &http.Cookie{Name: cookieName, Value: token, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode, MaxAge: int(sessionTime / time.Second)}
	if token == "" {
		c.MaxAge = -1
	}
	http.SetCookie(w, c)
}

// refuse shows what went wrong, on the page where one can go on.
func (a *api) refuse(w http.ResponseWriter, r *http.Request, err error) {
	words := wordsFor(r)
	switch {
	case errors.Is(err, errClosedPage):
		show(w, http.StatusNotFound, "nothing", view{W: words})
	case errors.Is(err, errSession):
		note := ""
		if tokenOf(r) != "" {
			note = words.SessionOver
			setToken(w, "")
		}
		status := http.StatusOK
		if r.Method == http.MethodPost {
			status, note = http.StatusUnauthorized, words.SessionOver
		}
		show(w, status, "sign-in", view{W: words, Note: note})
	case errors.Is(err, errCode):
		show(w, http.StatusUnauthorized, "sign-in", view{W: words, Note: words.WrongCode})
	case errors.Is(err, errTarget):
		a.overviewWith(w, r, http.StatusNotFound, words.NotDone)
	default:
		a.overviewWith(w, r, http.StatusInternalServerError, words.NotDone)
	}
}

func (a *api) showOverview(w http.ResponseWriter, r *http.Request) {
	note := ""
	if r.URL.RawQuery == "done" {
		note = wordsFor(r).Done
	}
	a.overviewWith(w, r, http.StatusOK, note)
}

func (a *api) overviewWith(w http.ResponseWriter, r *http.Request, status int, note string) {
	o, err := a.overview(tokenOf(r))
	if errors.Is(err, errSession) && status == http.StatusInternalServerError {
		show(w, status, "sign-in", view{W: wordsFor(r), Note: note})
		return
	}
	if err != nil {
		a.refuse(w, r, err)
		return
	}
	words := wordsFor(r)
	v := view{W: words, Note: note, Form: o.Form, Age: words.age(int(o.Age.Minutes())), Session: words.session(max(1, int((o.Left+time.Minute-1)/time.Minute)))}
	row := func(t target, small string) rowView {
		return rowView{W: words, Name: t.Name, Small: small, Closed: t.Closed, Self: t.Self, Link: "/block?" + url.Values{"kind": {t.Kind}, "id": {t.ID}}.Encode()}
	}
	for _, t := range o.Devices {
		if t.Owner == "" {
			t.Owner = words.NoUser
		}
		v.Devices = append(v.Devices, row(t, t.Owner))
	}
	for _, t := range o.Persons {
		small := ""
		if t.Self {
			small = words.You
		}
		v.Persons = append(v.Persons, row(t, small))
	}
	show(w, status, "overview", v)
}

func (a *api) postSignIn(w http.ResponseWriter, r *http.Request) {
	// The attempt is paid for before the code is looked at, so that many at once are no way around the limit.
	if !a.codes.take(from(r), a.now().steady) {
		w.Header().Set("Retry-After", "900")
		show(w, http.StatusTooManyRequests, "sign-in", view{W: wordsFor(r), Note: wordsFor(r).TooMany})
		return
	}
	token, err := a.signIn(r.PostForm.Get("code"))
	if err != nil {
		if !errors.Is(err, errCode) {
			a.codes.giveBack(from(r))
		}
		a.refuse(w, r, err)
		return
	}
	a.codes.giveBack(from(r))
	setToken(w, token)
	http.Redirect(w, r, "/", http.StatusSeeOther)
}

func (a *api) postSignOut(w http.ResponseWriter, r *http.Request) {
	a.signOut(tokenOf(r), r.PostForm.Get("form"))
	setToken(w, "")
	http.Redirect(w, r, "/", http.StatusSeeOther)
}

func (a *api) showAsk(w http.ResponseWriter, r *http.Request) {
	t, form, err := a.ask(tokenOf(r), r.URL.Query().Get("kind"), r.URL.Query().Get("id"))
	if err != nil {
		a.refuse(w, r, err)
		return
	}
	words := wordsFor(r)
	show(w, http.StatusOK, "ask", view{W: words, Heading: words.question(t.Name), Target: t, Form: form})
}

func (a *api) postBlock(w http.ResponseWriter, r *http.Request) {
	if err := a.block(tokenOf(r), r.PostForm.Get("form"), r.PostForm.Get("kind"), r.PostForm.Get("id")); err != nil {
		a.refuse(w, r, err)
		return
	}
	http.Redirect(w, r, "/?done", http.StatusSeeOther)
}
