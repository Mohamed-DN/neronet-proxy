package main

import (
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

const langItalian = 0x10

var (
	kernel32           = windows.NewLazySystemDLL("kernel32.dll")
	getConsoleWindow   = kernel32.NewProc("GetConsoleWindow")
	consoleProcessList = kernel32.NewProc("GetConsoleProcessList")
	freeConsole        = kernel32.NewProc("FreeConsole")
	uiLanguage         = kernel32.NewProc("GetUserDefaultUILanguage")
)

// alone is whether nobody typed a command: there is no console, or Windows made one for this program only. From Windows 11
// 24H2 the manifest (winres) asks for none; an older Windows shows its window for a moment.
func alone() bool {
	var ids [2]uint32
	n, _, _ := consoleProcessList.Call(uintptr(unsafe.Pointer(&ids[0])), uintptr(len(ids)))
	return n <= 1
}

func leaveWindow() {
	if window, _, _ := getConsoleWindow.Call(); window != 0 {
		_, _, _ = freeConsole.Call()
	}
}

func words() windowWords {
	if language, _, _ := uiLanguage.Call(); language&0x3ff == langItalian {
		return italian
	}
	return english
}

// say shows a small window where there is no console to write to.
func say(text string) {
	if !alone() {
		fmt.Println(text)
		return
	}
	body, err := windows.UTF16PtrFromString(text)
	if err != nil {
		return
	}
	title, _ := windows.UTF16PtrFromString("neronet-sign")
	_, _ = windows.MessageBox(0, body, title, windows.MB_OK|windows.MB_ICONINFORMATION|windows.MB_SETFOREGROUND)
}
