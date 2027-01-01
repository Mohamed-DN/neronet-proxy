package main

import (
	"errors"
	"fmt"
)

// The icon, the description and the manifest of the Windows program.
//go:generate go run github.com/tc-hib/go-winres@v0.3.3 make --in winres/winres.json --arch amd64,arm64 --out rsrc

// windowWords is what the program says without its page: only that there is none.
type windowWords struct{ port, other, noBrowser string }

var (
	english = windowWords{
		port:      "Another program uses port " + pagePort + " of this computer. Close it, or restart the computer, then open neronet-sign again.",
		other:     "neronet-sign couldn't open its page.",
		noBrowser: "The browser didn't open. Copy this address into it:",
	}
	italian = windowWords{
		port:      "Un altro programma usa la porta " + pagePort + " di questo computer. Chiudilo, o riavvia il computer, poi apri di nuovo neronet-sign.",
		other:     "neronet-sign non è riuscito ad aprire la sua pagina.",
		noBrowser: "Il browser non si è aperto. Copia questo indirizzo nel browser:",
	}
)

func (w windowWords) problem(err error) string {
	if errors.Is(err, errPortTaken) {
		return w.port
	}
	return fmt.Sprintf("%s\n\n%v", w.other, err)
}
