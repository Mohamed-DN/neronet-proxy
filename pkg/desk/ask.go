package desk

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"runtime"
	"strings"
	"syscall"
	"time"
)

// Answer is what the person at the screen said.
type Answer int

const (
	No Answer = iota
	Watch
	Control
)

// Desk is the person in front of the computer.
type Desk interface {
	// Ask puts the question on the screen and waits. An error, and the end of ctx, mean no. With forever, a yes to
	// using the computer is also one for every later visit from this device.
	Ask(ctx context.Context, name, device string, forever bool) (Answer, error)
	// Show keeps a window up for as long as somebody is connected, and returns when it is closed: that ends the
	// session. A session whose window cannot be shown ends as well.
	Show(ctx context.Context, name string, control bool) error
	// Tell says in passing that somebody came in who need not ask.
	Tell(name string)
}

// Dialogs asks with zenity, which GNOME has and the other desktops have as a package.
type Dialogs struct{ Italian bool }

// Say picks the language.
func (d Dialogs) Say(en, it string) string {
	if d.Italian {
		return it
	}
	return en
}

// tooSoon is how long after the start of the question a yes does not count: it takes a moment to come up, and then has
// the keyboard's focus. Whoever was typing at that moment has not read it.
const tooSoon = 3 * time.Second

// dialog has zenity show a window until it is answered or ctx ends, and gives back what it printed.
func dialog(ctx context.Context, text string, args ...string) (string, error) {
	runtime.LockOSThread() // see tie
	defer runtime.UnlockOSThread()
	cmd := exec.CommandContext(ctx, "zenity", args...)
	cmd.Stdin = strings.NewReader(text)
	tie(cmd)
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = time.Second
	out, err := cmd.Output()
	if cmd.ProcessState != nil && cmd.ProcessState.Success() {
		err = nil // answered, even if ctx ended at the same moment
	}
	return string(out), err
}

// Ask puts the question again after a yes that came too soon.
func (d Dialogs) Ask(ctx context.Context, name, device string, forever bool) (Answer, error) {
	for {
		shown := time.Now()
		answer, err := d.ask(ctx, name, device, forever)
		if err != nil || answer == No || time.Since(shown) >= tooSoon {
			return answer, err
		}
	}
}

func (d Dialogs) ask(ctx context.Context, name, device string, forever bool) (Answer, error) {
	watch := d.Say("Watch only", "Solo guardare")
	text := d.Say("%s wants to see and use this computer.\nDevice: %s\n\nWithout an answer, nobody comes in. A yes in the first 3 seconds does not count.",
		"%s vuole vedere e usare questo computer.\nDispositivo: %s\n\nSenza risposta non entra nessuno. Un sì nei primi 3 secondi non vale.")
	text = fmt.Sprintf(text, name, device)
	if forever {
		text += "\n\n" + d.Say("They count as an owner of this computer. If you allow it, this device comes in WITHOUT ASKING from now on. Allow it only if you know that the device is theirs.",
			"È tra i proprietari di questo computer. Se consenti, da ora questo dispositivo entra SENZA CHIEDERE. Consenti solo se sai che il dispositivo è suo.")
	}
	// --default-cancel: Enter, pressed by somebody who was typing when the window came up, must not mean yes.
	out, err := dialog(ctx, "", "--question", "--no-markup", "--default-cancel", "--modal",
		"--title=NeroNet", "--width=420", "--text="+text,
		"--ok-label="+d.Say("Allow", "Consenti"), "--cancel-label="+d.Say("Refuse", "Rifiuta"),
		"--extra-button="+watch)
	var exit *exec.ExitError
	switch {
	case ctx.Err() != nil:
		return No, ctx.Err()
	case err == nil:
		return Control, nil
	case strings.TrimSpace(out) == watch:
		return Watch, nil
	case errors.As(err, &exit) && exit.ExitCode() == 1 && !strings.Contains(string(exit.Stderr), "display"):
		return No, nil // GTK warns on stderr about many things that do not matter here
	case errors.As(err, &exit):
		return No, fmt.Errorf("the question could not be shown: %w: %s", err, strings.TrimSpace(string(exit.Stderr)))
	}
	return No, fmt.Errorf("the question could not be shown: %w", err)
}

func (d Dialogs) Show(ctx context.Context, name string, control bool) error {
	text := d.Say("%s is looking at this screen.", "%s sta guardando questo schermo.")
	if control {
		text = d.Say("%s is using this computer.", "%s sta usando questo computer.")
	}
	// The window comes up with the keyboard's focus, and the first space or Enter that the visitor types goes to it. So
	// the focus is on a text, and the button works only after a click on the box. Escape closes it: it comes back.
	for {
		shown := time.Now()
		_, err := dialog(ctx, fmt.Sprintf(text, name), "--text-info", "--title=NeroNet", "--width=360", "--height=200",
			"--checkbox="+d.Say("End the visit", "Chiudi la visita"), "--ok-label="+d.Say("End now", "Chiudi ora"),
			"--cancel-label="+d.Say("Keep it open", "Lascia aperta"))
		var exit *exec.ExitError
		if ctx.Err() == nil && errors.As(err, &exit) && exit.ExitCode() == 1 && time.Since(shown) > 300*time.Millisecond {
			continue
		}
		return err
	}
}

func (d Dialogs) Tell(name string) {
	go func() {
		_, _ = dialog(context.Background(), "", "--notification", "--text="+
			fmt.Sprintf(d.Say("%s is using this computer through NeroNet.", "%s sta usando questo computer con NeroNet."), name))
	}()
}

// Sharing shows who may come to this screen, and returns when the person closes the window. An error means that it could
// not be shown.
func (d Dialogs) Sharing(ctx context.Context, s State) error {
	text := d.Say("This screen can be seen through NeroNet.", "Questo schermo si può vedere con NeroNet.")
	if !s.Connected {
		text = d.Say("NeroNet is not connected on this computer. Until it is, nobody can come in.",
			"NeroNet non è connesso su questo computer. Finché non lo è, non può entrare nessuno.")
	} else if !s.Open {
		text = d.Say("Nobody can see this screen: its address could not be opened. Perhaps another program, or another account of this computer, is sharing a screen already.",
			"Nessuno può vedere questo schermo: non è stato possibile aprire il suo indirizzo. Forse un altro programma, o un altro utente di questo computer, sta già condividendo uno schermo.")
	} else if len(s.Ask)+len(s.Free) == 0 {
		text = d.Say("Nobody may ask for this screen yet.\n\nOn NeroNet's site, open Services, add this computer as a remote desktop and choose who.",
			"Per ora nessuno può chiedere di vedere questo schermo.\n\nSul sito di NeroNet apri Servizi, aggiungi questo computer come desktop remoto e scegli chi.")
	}
	if len(s.Ask) > 0 {
		text += "\n\n" + fmt.Sprintf(d.Say("Can ask, and come in after a yes here: %s", "Possono chiedere, ed entrano dopo un sì qui: %s"), d.list(s.Ask))
	}
	if len(s.Free) > 0 {
		text += "\n\n" + fmt.Sprintf(d.Say("Come in without asking, after a first yes for each device: %s", "Entrano senza chiedere, dopo un primo sì per ogni dispositivo: %s"), d.list(s.Free))
	}
	_, err := dialog(ctx, "", "--info", "--no-markup", "--width=420",
		"--title="+d.Say("NeroNet - this screen", "NeroNet - questo schermo"), "--text="+text,
		"--ok-label="+d.Say("Stop sharing", "Smetti di condividere"))
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == 1 && !strings.Contains(string(exit.Stderr), "display") {
		return nil // Escape, or the cross of the window
	}
	if err != nil {
		return fmt.Errorf("the window could not be shown: %w", err)
	}
	return nil
}

func (d Dialogs) list(names []string) string {
	const most = 10
	if len(names) > most {
		return strings.Join(names[:most], ", ") + fmt.Sprintf(d.Say(" and %d more", " e altri %d"), len(names)-most)
	}
	return strings.Join(names, ", ")
}

// Fail says what went wrong to somebody who has no terminal in front of them.
func (d Dialogs) Fail(ctx context.Context, text string) {
	_, _ = dialog(ctx, "", "--error", "--no-markup", "--title=NeroNet", "--width=420", "--text="+text)
}
