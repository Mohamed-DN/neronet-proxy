//go:build windows

package killswitch

// A direct binding of the few fwpuclnt.dll calls the kill switch needs (the Windows Filtering Platform
// management API). It replaces github.com/tailscale/wf, which filled memory outside the Go heap with
// structures that hold Go pointers and relied on //go:notinheap (only Tailscale's own toolchain honours it)
// to leave out the write barrier; the standard toolchain crashed with "bulkBarrierPreWrite: unaligned
// arguments" when a collection was marking during such a store.
//
// THE MEMORY RULE of this file. Everything WFP reads or keeps a pointer into is one of two things:
//
//  1. A structure in the arena below: memory from windows.LocalAlloc, which the Go runtime does not know.
//     Its Go types (the fwpm* structs) hold NO Go pointers: every pointer-sized field is a uintptr that holds
//     an address inside the same arena (or 0), and the rest are integers, GUIDs and arrays. A store into
//     such a structure needs no write barrier, whatever the compiler does, and the collector has nothing
//     to scan in it. TestNativeTypesHoldNoGoPointers checks this on the types themselves. The arena is
//     freed only after the call that uses it has returned.
//  2. A small Go variable (an out-parameter such as an engine handle, or a GUID passed by address) whose
//     address is converted with uintptr(unsafe.Pointer(&v)) inside the argument list of LazyProc.Call,
//     which is marked //go:uintptrescapes: the variable is kept alive and not moved until the call is over.
//
// Nothing else crosses the boundary. In particular no Go pointer is ever stored in memory WFP owns or in
// the arena, and no pointer returned by WFP (the application id blob) is kept: it is copied into a Go
// string and released with FwpmFreeMemory0 before the function returns.
//
// The layouts are those of the 64-bit Windows headers (fwpmtypes.h, fwptypes.h); the unit tests compare
// sizes and offsets against the documented values. Windows on 32 bits is not supported (see below).

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// The layouts below are the 64-bit ones. This line does not compile on a 32-bit target (the constant
// would be negative), which is the point: a wrong layout must not build.
const _ = uint(unsafe.Sizeof(uintptr(0)) - 8)

// Layers, fields, actions and data types (fwpmu.h, fwpmtypes.h, fwptypes.h).
var (
	layerALEAuthConnectV4 = windows.GUID{Data1: 0xc38d57d1, Data2: 0x05a7, Data3: 0x4c33, Data4: [8]byte{0x90, 0x4f, 0x7f, 0xbc, 0xee, 0xe6, 0x0e, 0x82}}
	layerALEAuthConnectV6 = windows.GUID{Data1: 0x4a72393b, Data2: 0x319f, Data3: 0x44bc, Data4: [8]byte{0x84, 0xc3, 0xba, 0x54, 0xdc, 0xb3, 0xb6, 0xb4}}

	fieldALEAppID         = windows.GUID{Data1: 0xd78e1e87, Data2: 0x8644, Data3: 0x4ea5, Data4: [8]byte{0x94, 0x37, 0xd8, 0x09, 0xec, 0xef, 0xc9, 0x71}}
	fieldFlags            = windows.GUID{Data1: 0x632ce23b, Data2: 0x5167, Data3: 0x435c, Data4: [8]byte{0x86, 0xd7, 0xe9, 0x03, 0x68, 0x4a, 0xa8, 0x0c}}
	fieldIPLocalInterface = windows.GUID{Data1: 0x4cd62a49, Data2: 0x59c3, Data3: 0x4969, Data4: [8]byte{0xb7, 0xf3, 0xbd, 0xa5, 0xd3, 0x28, 0x90, 0xa4}}
	fieldIPLocalPort      = windows.GUID{Data1: 0x0c1ba1af, Data2: 0x5765, Data3: 0x453f, Data4: [8]byte{0xaf, 0x22, 0xa8, 0xf7, 0x91, 0xac, 0x77, 0x5b}}
	fieldIPProtocol       = windows.GUID{Data1: 0x3971ef2b, Data2: 0x623e, Data3: 0x4f9a, Data4: [8]byte{0x8c, 0xb1, 0x6e, 0x79, 0xb8, 0x06, 0xb9, 0xa7}}
	fieldIPRemoteAddress  = windows.GUID{Data1: 0xb235ae9a, Data2: 0x1d64, Data3: 0x49b8, Data4: [8]byte{0xa4, 0x4c, 0x5f, 0xf3, 0xd9, 0x09, 0x50, 0x45}}
	fieldIPRemotePort     = windows.GUID{Data1: 0xc35a604d, Data2: 0xd22b, Data3: 0x4e1a, Data4: [8]byte{0x91, 0xb4, 0x68, 0xf6, 0x74, 0xee, 0x67, 0x4b}}
)

const (
	actionBlock  uint32 = 0x1001 // FWP_ACTION_BLOCK
	actionPermit uint32 = 0x1002 // FWP_ACTION_PERMIT

	matchEqual       uint32 = 0 // FWP_MATCH_EQUAL
	matchFlagsAllSet uint32 = 6 // FWP_MATCH_FLAGS_ALL_SET

	conditionFlagIsLoopback conditionFlag = 1 // FWP_CONDITION_FLAG_IS_LOOPBACK

	ipProtoTCP ipProto = 6
	ipProtoUDP ipProto = 17

	// FWP_DATA_TYPE
	dataTypeUint8       uint32 = 1
	dataTypeUint16      uint32 = 2
	dataTypeUint32      uint32 = 3
	dataTypeUint64      uint32 = 4
	dataTypeByteArray16 uint32 = 11
	dataTypeByteBlob    uint32 = 12
	dataTypeV4AddrMask  uint32 = 256
	dataTypeV6AddrMask  uint32 = 257

	providerFlagPersistent uint32 = 0x01 // FWPM_PROVIDER_FLAG_PERSISTENT
	sublayerFlagPersistent uint32 = 0x01 // FWPM_SUBLAYER_FLAG_PERSISTENT
	filterFlagPersistent   uint32 = 0x01 // FWPM_FILTER_FLAG_PERSISTENT
	filterFlagClearAction  uint32 = 0x08 // FWPM_FILTER_FLAG_CLEAR_ACTION_RIGHT: a hard action

	authnWinNT = 10 // RPC_C_AUTHN_WINNT
)

// Typed values the rule specifications carry (the marshalling picks the WFP data type from the Go type).
type (
	ipProto       uint8
	conditionFlag uint32
)

// match is one condition of a filter: Field Op Value.
type match struct {
	Field windows.GUID
	Op    uint32
	Value any // string (an application id), uint64, uint32, conditionFlag, ipProto, uint16, netip.Addr, netip.Prefix
}

// filter is what a FWPM_FILTER0 is built from.
type filter struct {
	ID, Provider, Layer, Sublayer windows.GUID
	Name, Description             string
	Weight                        uint64
	Conditions                    []*match
	Action                        uint32
	Hard, Persistent              bool
}

// The structures WFP reads. No Go pointer in any of them (see the memory rule above): uintptr stands for
// every pointer.
type (
	fwpmDisplayData0 struct{ Name, Description uintptr }

	fwpmSession0 struct {
		SessionKey           windows.GUID
		DisplayData          fwpmDisplayData0
		Flags                uint32
		TxnWaitTimeoutMillis uint32
		ProcessID            uint32
		SID                  uintptr
		Username             uintptr
		KernelMode           uint32 // BOOL
	}

	fwpByteBlob struct {
		Size uint32
		Data uintptr
	}

	// fwpValue0 is FWP_VALUE0 and, with the same layout, FWP_CONDITION_VALUE0: a type and a union that holds
	// the value itself (up to 8 bytes) or a pointer into the arena.
	fwpValue0 struct {
		Type  uint32
		Value uintptr
	}

	fwpmProvider0 struct {
		ProviderKey  windows.GUID
		DisplayData  fwpmDisplayData0
		Flags        uint32
		ProviderData fwpByteBlob
		ServiceName  uintptr
	}

	fwpmSublayer0 struct {
		SublayerKey  windows.GUID
		DisplayData  fwpmDisplayData0
		Flags        uint32
		ProviderKey  uintptr
		ProviderData fwpByteBlob
		Weight       uint16
	}

	fwpmAction0 struct {
		Type uint32
		GUID windows.GUID
	}

	fwpmFilterCondition0 struct {
		FieldKey  windows.GUID
		MatchType uint32
		Value     fwpValue0
	}

	fwpmFilter0 struct {
		FilterKey           windows.GUID
		DisplayData         fwpmDisplayData0
		Flags               uint32
		ProviderKey         uintptr
		ProviderData        fwpByteBlob
		LayerKey            windows.GUID
		SublayerKey         windows.GUID
		Weight              fwpValue0
		NumFilterConditions uint32
		FilterConditions    uintptr
		Action              fwpmAction0
		Context             [2]uint64 // the union of rawContext (UINT64) and providerContextKey (GUID)
		Reserved            uintptr
		FilterID            uint64
		EffectiveWeight     fwpValue0
	}

	fwpV4AddrAndMask struct{ Addr, Mask uint32 }

	fwpV6AddrAndMask struct {
		Addr         [16]byte
		PrefixLength uint8
	}
)

// arena is memory from windows.LocalAlloc: zeroed, 8-byte aligned, never moved, invisible to the Go runtime.
// Addresses in it are uintptr. Free it only after the WFP call that reads it has returned.
type arena struct {
	chunks []uintptr
	cur    uintptr
	left   uintptr
}

const arenaChunk = 4096

// addr turns an address (from LocalAlloc or from WFP) into a pointer to read or write through. The address
// is never a Go pointer, so the usual rules about uintptr to unsafe.Pointer do not apply; the form is the
// one go vet accepts.
func addr(u uintptr) unsafe.Pointer { return *(*unsafe.Pointer)(unsafe.Pointer(&u)) }

func (a *arena) alloc(n uintptr) (uintptr, error) {
	n = (n + 7) &^ 7
	if n == 0 {
		n = 8
	}
	if a.left < n {
		size := uintptr(arenaChunk)
		if n > size {
			size = n
		}
		h, err := windows.LocalAlloc(windows.LPTR, uint32(size))
		if err != nil {
			return 0, fmt.Errorf("allocating memory for the filter platform: %w", err)
		}
		a.chunks = append(a.chunks, uintptr(h))
		a.cur, a.left = uintptr(h), size
	}
	p := a.cur
	a.cur += n
	a.left -= n
	return p, nil
}

func (a *arena) free() {
	for _, c := range a.chunks {
		_, _ = windows.LocalFree(windows.Handle(c))
	}
	a.chunks, a.cur, a.left = nil, 0, 0
}

// allocOf returns a zeroed T in the arena. T must hold no Go pointers.
func allocOf[T any](a *arena) (*T, uintptr, error) {
	var zero T
	p, err := a.alloc(unsafe.Sizeof(zero))
	if err != nil {
		return nil, 0, err
	}
	return (*T)(addr(p)), p, nil
}

// bytes copies b into the arena; an empty slice is a null pointer.
func (a *arena) bytes(b []byte) (uintptr, error) {
	if len(b) == 0 {
		return 0, nil
	}
	p, err := a.alloc(uintptr(len(b)))
	if err != nil {
		return 0, err
	}
	copy(unsafe.Slice((*byte)(addr(p)), len(b)), b)
	return p, nil
}

// utf16 copies s into the arena as a NUL-terminated UTF-16 string; an empty string is a null pointer.
func (a *arena) utf16(s string) (uintptr, error) {
	if s == "" {
		return 0, nil
	}
	u, err := windows.UTF16FromString(s)
	if err != nil {
		return 0, err
	}
	p, err := a.alloc(2 * uintptr(len(u)))
	if err != nil {
		return 0, err
	}
	copy(unsafe.Slice((*uint16)(addr(p)), len(u)), u)
	return p, nil
}

// utf16Blob is s as the bytes of a NUL-terminated UTF-16 string and their count (the form of an application
// id blob, terminator included).
func (a *arena) utf16Blob(s string) (uintptr, uint32, error) {
	u, err := windows.UTF16FromString(s)
	if err != nil {
		return 0, 0, err
	}
	p, err := a.utf16(s)
	return p, uint32(2 * len(u)), err
}

func (a *arena) guid(g windows.GUID) (uintptr, error) {
	if g == (windows.GUID{}) {
		return 0, nil
	}
	v, p, err := allocOf[windows.GUID](a)
	if err != nil {
		return 0, err
	}
	*v = g
	return p, nil
}

func (a *arena) displayData(name, desc string) (fwpmDisplayData0, error) {
	n, err := a.utf16(name)
	if err != nil {
		return fwpmDisplayData0{}, err
	}
	d, err := a.utf16(desc)
	return fwpmDisplayData0{Name: n, Description: d}, err
}

func u32FromIPv4(ip netip.Addr) uint32 {
	b := ip.As4()
	return binary.BigEndian.Uint32(b[:])
}

// value marshals v into the type and union of a FWP_CONDITION_VALUE0 (or a FWP_VALUE0): small values inline,
// the rest in the arena.
func (a *arena) value(v any) (uint32, uintptr, error) {
	switch x := v.(type) {
	case uint8:
		return dataTypeUint8, uintptr(x), nil
	case ipProto:
		return dataTypeUint8, uintptr(x), nil
	case uint16:
		return dataTypeUint16, uintptr(x), nil
	case uint32:
		return dataTypeUint32, uintptr(x), nil
	case conditionFlag:
		return dataTypeUint32, uintptr(x), nil
	case uint64:
		p, pp, err := allocOf[uint64](a)
		if err != nil {
			return 0, 0, err
		}
		*p = x
		return dataTypeUint64, pp, nil
	case string: // an application id: a byte blob of UTF-16, terminator included
		data, n, err := a.utf16Blob(x)
		if err != nil {
			return 0, 0, err
		}
		b, bp, err := allocOf[fwpByteBlob](a)
		if err != nil {
			return 0, 0, err
		}
		*b = fwpByteBlob{Size: n, Data: data}
		return dataTypeByteBlob, bp, nil
	case netip.Addr:
		if x.Is4() {
			return dataTypeUint32, uintptr(u32FromIPv4(x)), nil
		}
		b16 := x.As16()
		p, err := a.bytes(b16[:])
		return dataTypeByteArray16, p, err
	case netip.Prefix:
		if x.Addr().Is4() {
			m, mp, err := allocOf[fwpV4AddrAndMask](a)
			if err != nil {
				return 0, 0, err
			}
			m.Addr = u32FromIPv4(x.Masked().Addr())
			m.Mask = (^uint32(0)) << (32 - x.Bits())
			return dataTypeV4AddrMask, mp, nil
		}
		m, mp, err := allocOf[fwpV6AddrAndMask](a)
		if err != nil {
			return 0, 0, err
		}
		m.Addr = x.Addr().As16()
		m.PrefixLength = uint8(x.Bits())
		return dataTypeV6AddrMask, mp, nil
	}
	return 0, 0, fmt.Errorf("cannot map Go type %T to a filter value", v)
}

func (a *arena) conditions(ms []*match) (uintptr, error) {
	if len(ms) == 0 {
		return 0, nil
	}
	var zero fwpmFilterCondition0
	base, err := a.alloc(uintptr(len(ms)) * unsafe.Sizeof(zero))
	if err != nil {
		return 0, err
	}
	arr := unsafe.Slice((*fwpmFilterCondition0)(addr(base)), len(ms))
	for i, m := range ms {
		typ, val, err := a.value(m.Value)
		if err != nil {
			return 0, fmt.Errorf("invalid condition %d: %w", i, err)
		}
		arr[i] = fwpmFilterCondition0{FieldKey: m.Field, MatchType: m.Op, Value: fwpValue0{Type: typ, Value: val}}
	}
	return base, nil
}

func marshalProvider(a *arena, id windows.GUID, name, desc string, persistent bool) (uintptr, error) {
	p, pp, err := allocOf[fwpmProvider0](a)
	if err != nil {
		return 0, err
	}
	dd, err := a.displayData(name, desc)
	if err != nil {
		return 0, err
	}
	*p = fwpmProvider0{ProviderKey: id, DisplayData: dd}
	if persistent {
		p.Flags = providerFlagPersistent
	}
	return pp, nil
}

func marshalSublayer(a *arena, id, provider windows.GUID, name, desc string, persistent bool, weight uint16) (uintptr, error) {
	s, sp, err := allocOf[fwpmSublayer0](a)
	if err != nil {
		return 0, err
	}
	dd, err := a.displayData(name, desc)
	if err != nil {
		return 0, err
	}
	pk, err := a.guid(provider)
	if err != nil {
		return 0, err
	}
	*s = fwpmSublayer0{SublayerKey: id, DisplayData: dd, ProviderKey: pk, Weight: weight}
	if persistent {
		s.Flags = sublayerFlagPersistent
	}
	return sp, nil
}

func marshalFilter(a *arena, r *filter) (*fwpmFilter0, uintptr, error) {
	conds, err := a.conditions(r.Conditions)
	if err != nil {
		return nil, 0, err
	}
	wtyp, wval, err := a.value(r.Weight)
	if err != nil {
		return nil, 0, err
	}
	dd, err := a.displayData(r.Name, r.Description)
	if err != nil {
		return nil, 0, err
	}
	pk, err := a.guid(r.Provider)
	if err != nil {
		return nil, 0, err
	}
	f, fp, err := allocOf[fwpmFilter0](a)
	if err != nil {
		return nil, 0, err
	}
	*f = fwpmFilter0{
		FilterKey: r.ID, DisplayData: dd, ProviderKey: pk, LayerKey: r.Layer, SublayerKey: r.Sublayer,
		Weight:              fwpValue0{Type: wtyp, Value: wval},
		NumFilterConditions: uint32(len(r.Conditions)), FilterConditions: conds,
		Action: fwpmAction0{Type: r.Action},
	}
	if r.Hard {
		f.Flags |= filterFlagClearAction
	}
	if r.Persistent {
		f.Flags |= filterFlagPersistent
	}
	return f, fp, nil
}

// The calls.
var (
	fwpuclnt = windows.NewLazySystemDLL("fwpuclnt.dll")

	procEngineOpen        = fwpuclnt.NewProc("FwpmEngineOpen0")
	procEngineClose       = fwpuclnt.NewProc("FwpmEngineClose0")
	procTransactionBegin  = fwpuclnt.NewProc("FwpmTransactionBegin0")
	procTransactionCommit = fwpuclnt.NewProc("FwpmTransactionCommit0")
	procTransactionAbort  = fwpuclnt.NewProc("FwpmTransactionAbort0")
	procProviderAdd       = fwpuclnt.NewProc("FwpmProviderAdd0")
	procProviderDelete    = fwpuclnt.NewProc("FwpmProviderDeleteByKey0")
	procSubLayerAdd       = fwpuclnt.NewProc("FwpmSubLayerAdd0")
	procSubLayerDelete    = fwpuclnt.NewProc("FwpmSubLayerDeleteByKey0")
	procFilterAdd         = fwpuclnt.NewProc("FwpmFilterAdd0")
	procFilterDelete      = fwpuclnt.NewProc("FwpmFilterDeleteByKey0")
	procGetAppID          = fwpuclnt.NewProc("FwpmGetAppIdFromFileName0")
	procFreeMemory        = fwpuclnt.NewProc("FwpmFreeMemory0")
)

// fwpErr turns the DWORD a FwpmXxx0 call returns (0 is success) into an error. The values are Win32 errors or
// FWP_E_* codes, which syscall.Errno carries as they are.
func fwpErr(r uintptr) error {
	if r == 0 {
		return nil
	}
	return syscall.Errno(r)
}

// engine is an open session with the filtering engine.
type engine struct{ h uintptr }

func openEngine(name, desc string) (*engine, error) {
	var a arena
	defer a.free()
	s, sp, err := allocOf[fwpmSession0](&a)
	if err != nil {
		return nil, err
	}
	dd, err := a.displayData(name, desc)
	if err != nil {
		return nil, err
	}
	s.DisplayData = dd
	var h uintptr
	r, _, _ := procEngineOpen.Call(0, authnWinNT, 0, sp, uintptr(unsafe.Pointer(&h)))
	if err := fwpErr(r); err != nil {
		return nil, err
	}
	return &engine{h: h}, nil
}

func (e *engine) close() {
	if e.h != 0 {
		_, _, _ = procEngineClose.Call(e.h)
		e.h = 0
	}
}

func (e *engine) begin() error {
	r, _, _ := procTransactionBegin.Call(e.h, 0)
	return fwpErr(r)
}
func (e *engine) commit() error {
	r, _, _ := procTransactionCommit.Call(e.h)
	return fwpErr(r)
}
func (e *engine) abort() {
	_, _, _ = procTransactionAbort.Call(e.h)
}

func (e *engine) addProvider(id windows.GUID, name, desc string, persistent bool) error {
	var a arena
	defer a.free()
	p, err := marshalProvider(&a, id, name, desc, persistent)
	if err != nil {
		return err
	}
	r, _, _ := procProviderAdd.Call(e.h, p, 0)
	return fwpErr(r)
}

func (e *engine) addSublayer(id, provider windows.GUID, name, desc string, persistent bool, weight uint16) error {
	var a arena
	defer a.free()
	p, err := marshalSublayer(&a, id, provider, name, desc, persistent, weight)
	if err != nil {
		return err
	}
	r, _, _ := procSubLayerAdd.Call(e.h, p, 0)
	return fwpErr(r)
}

func (e *engine) addFilter(f *filter) error {
	var a arena
	defer a.free()
	_, p, err := marshalFilter(&a, f)
	if err != nil {
		return err
	}
	var id uint64
	r, _, _ := procFilterAdd.Call(e.h, p, 0, uintptr(unsafe.Pointer(&id)))
	return fwpErr(r)
}

func (e *engine) deleteFilter(key windows.GUID) error {
	r, _, _ := procFilterDelete.Call(e.h, uintptr(unsafe.Pointer(&key)))
	return fwpErr(r)
}
func (e *engine) deleteSublayer(key windows.GUID) error {
	r, _, _ := procSubLayerDelete.Call(e.h, uintptr(unsafe.Pointer(&key)))
	return fwpErr(r)
}
func (e *engine) deleteProvider(key windows.GUID) error {
	r, _, _ := procProviderDelete.Call(e.h, uintptr(unsafe.Pointer(&key)))
	return fwpErr(r)
}

// appID returns the application id WFP derives from an executable's path: the UTF-16 text of the blob (the
// kernel's form of the path), which the filters match on.
func appID(path string) (string, error) {
	var a arena
	defer a.free()
	p, err := a.utf16(path)
	if err != nil {
		return "", err
	}
	var blob uintptr // set by the call to a block of WFP's own memory
	r, _, _ := procGetAppID.Call(p, uintptr(unsafe.Pointer(&blob)))
	if err := fwpErr(r); err != nil {
		return "", err
	}
	defer procFreeMemory.Call(uintptr(unsafe.Pointer(&blob)))
	b := (*fwpByteBlob)(addr(blob))
	if b.Size < 2 || b.Data == 0 {
		return "", errors.New("the platform returned an empty application id")
	}
	return windows.UTF16ToString(unsafe.Slice((*uint16)(addr(b.Data)), b.Size/2)), nil
}
