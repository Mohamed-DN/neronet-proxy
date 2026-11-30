//go:build windows

package killswitch

import (
	"net/netip"
	"reflect"
	"runtime"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func count(specs []ruleSpec, name string) int {
	n := 0
	for _, s := range specs {
		if s.name == name {
			n++
		}
	}
	return n
}

// The meaning of a plan in WFP terms, with no engine: what is exempt, and that the block is last.
func TestWFPRulesExemptTheServiceLoopbackAndTheTunnelAndBlockTheRest(t *testing.T) {
	specs := wfpRules(Plan{DHCP: true}, "appid", 7, true)
	// One of each per IP version.
	for _, name := range []string{"service", "tunnel interface", "loopback", "block everything else"} {
		if got := count(specs, name); got != 2 {
			t.Errorf("%q: %d rules, want 2 (IPv4 and IPv6)", name, got)
		}
	}
	if count(specs, "dhcp") != 1 || count(specs, "dhcpv6") != 1 {
		t.Error("DHCP is not exempt on both versions")
	}
	for _, s := range specs {
		if s.name == "block everything else" {
			if !s.block || len(s.conds) != 0 || s.weight != weightBlock {
				t.Errorf("the block rule is %+v", s)
			}
			continue
		}
		if s.block || s.weight <= weightBlock {
			t.Errorf("exception %q is not above the block: %+v", s.name, s)
		}
	}
	// The service is matched by its program, nothing broader.
	for _, s := range specs {
		if s.name == "service" && (len(s.conds) != 1 || s.conds[0].Field != fieldALEAppID || s.conds[0].Value != "appid") {
			t.Errorf("the service exception is %+v", s.conds)
		}
	}
	if count(specs, "local network 10.0.0.0/8") != 0 {
		t.Error("the local network is exempt although it was not allowed")
	}
}

func TestWFPRulesLANAndEndpointsOnlyWhenAsked(t *testing.T) {
	ep := netip.MustParseAddrPort("203.0.113.9:443")
	specs := wfpRules(Plan{AllowLAN: true, TCP: []netip.AddrPort{ep}}, "appid", 0, false)
	if count(specs, "tunnel interface") != 0 {
		t.Error("a tunnel exception without a tunnel interface")
	}
	if count(specs, "local network 192.168.0.0/16") != 1 || count(specs, "local network fc00::/7") != 1 {
		t.Error("the local network is not exempt on both versions")
	}
	if count(specs, "endpoint "+ep.String()) != 1 {
		t.Errorf("an IPv4 endpoint is exempt %d times, want once (IPv4 layer only)", count(specs, "endpoint "+ep.String()))
	}
	if count(specs, "dhcp") != 0 {
		t.Error("DHCP is exempt although the plan did not ask")
	}
}

func TestWFPRuleKeysAreDistinct(t *testing.T) {
	seen := map[windows.GUID]bool{}
	for gen := 0; gen < 2; gen++ {
		for slot := 0; slot < maxSlots; slot++ {
			k := wfpRuleKey(gen, slot)
			if seen[k] {
				t.Fatalf("key repeated: gen %d slot %d", gen, slot)
			}
			seen[k] = true
		}
	}
}

// The largest plan the service can ask for must fit the slots of one generation.
func TestWFPRulesFitTheSlots(t *testing.T) {
	var udp, tcp []netip.AddrPort
	for i := 0; i < 6; i++ {
		udp = append(udp, netip.AddrPortFrom(netip.AddrFrom4([4]byte{203, 0, 113, byte(i + 1)}), 51820))
		tcp = append(tcp, netip.AddrPortFrom(netip.AddrFrom4([4]byte{198, 51, 100, byte(i + 1)}), 443))
	}
	specs := wfpRules(Plan{DHCP: true, AllowLAN: true, UDP: udp, TCP: tcp}, "appid", 7, true)
	if len(specs) > maxSlots {
		t.Errorf("%d rules for a plan with 12 endpoints, only %d slots", len(specs), maxSlots)
	}
}

// --- marshalling -----------------------------------------------------------------------------------------
//
// The sizes and offsets are those of the 64-bit layouts in fwpmtypes.h / fwptypes.h (amd64 and arm64 have the
// same ones). Written out by hand from the headers, not computed from the Go types.

func TestNativeLayoutsMatchTheWindowsHeaders(t *testing.T) {
	if unsafe.Sizeof(uintptr(0)) != 8 {
		t.Skip("64-bit layouts only")
	}
	type off struct {
		field string
		want  uintptr
		got   uintptr
	}
	var (
		dd   fwpmDisplayData0
		ss   fwpmSession0
		bl   fwpByteBlob
		val  fwpValue0
		prov fwpmProvider0
		sub  fwpmSublayer0
		act  fwpmAction0
		cnd  fwpmFilterCondition0
		flt  fwpmFilter0
		v4   fwpV4AddrAndMask
		v6   fwpV6AddrAndMask
	)
	sizes := []struct {
		name       string
		got, want  uintptr
		alignGot   uintptr
		alignWant  uintptr
		offsetList []off
	}{
		{"FWPM_DISPLAY_DATA0", unsafe.Sizeof(dd), 16, unsafe.Alignof(dd), 8, []off{
			{"description", 8, unsafe.Offsetof(dd.Description)}}},
		{"FWPM_SESSION0", unsafe.Sizeof(ss), 72, unsafe.Alignof(ss), 8, []off{
			{"displayData", 16, unsafe.Offsetof(ss.DisplayData)}, {"flags", 32, unsafe.Offsetof(ss.Flags)},
			{"txnWaitTimeoutInMSec", 36, unsafe.Offsetof(ss.TxnWaitTimeoutMillis)}, {"processId", 40, unsafe.Offsetof(ss.ProcessID)},
			{"sid", 48, unsafe.Offsetof(ss.SID)}, {"username", 56, unsafe.Offsetof(ss.Username)}, {"kernelMode", 64, unsafe.Offsetof(ss.KernelMode)}}},
		{"FWP_BYTE_BLOB", unsafe.Sizeof(bl), 16, unsafe.Alignof(bl), 8, []off{{"data", 8, unsafe.Offsetof(bl.Data)}}},
		{"FWP_VALUE0", unsafe.Sizeof(val), 16, unsafe.Alignof(val), 8, []off{{"value", 8, unsafe.Offsetof(val.Value)}}},
		{"FWPM_PROVIDER0", unsafe.Sizeof(prov), 64, unsafe.Alignof(prov), 8, []off{
			{"displayData", 16, unsafe.Offsetof(prov.DisplayData)}, {"flags", 32, unsafe.Offsetof(prov.Flags)},
			{"providerData", 40, unsafe.Offsetof(prov.ProviderData)}, {"serviceName", 56, unsafe.Offsetof(prov.ServiceName)}}},
		{"FWPM_SUBLAYER0", unsafe.Sizeof(sub), 72, unsafe.Alignof(sub), 8, []off{
			{"displayData", 16, unsafe.Offsetof(sub.DisplayData)}, {"flags", 32, unsafe.Offsetof(sub.Flags)},
			{"providerKey", 40, unsafe.Offsetof(sub.ProviderKey)}, {"providerData", 48, unsafe.Offsetof(sub.ProviderData)},
			{"weight", 64, unsafe.Offsetof(sub.Weight)}}},
		{"FWPM_ACTION0", unsafe.Sizeof(act), 20, unsafe.Alignof(act), 4, []off{{"filterType", 4, unsafe.Offsetof(act.GUID)}}},
		{"FWPM_FILTER_CONDITION0", unsafe.Sizeof(cnd), 40, unsafe.Alignof(cnd), 8, []off{
			{"matchType", 16, unsafe.Offsetof(cnd.MatchType)}, {"conditionValue", 24, unsafe.Offsetof(cnd.Value)}}},
		{"FWPM_FILTER0", unsafe.Sizeof(flt), 200, unsafe.Alignof(flt), 8, []off{
			{"displayData", 16, unsafe.Offsetof(flt.DisplayData)}, {"flags", 32, unsafe.Offsetof(flt.Flags)},
			{"providerKey", 40, unsafe.Offsetof(flt.ProviderKey)}, {"providerData", 48, unsafe.Offsetof(flt.ProviderData)},
			{"layerKey", 64, unsafe.Offsetof(flt.LayerKey)}, {"subLayerKey", 80, unsafe.Offsetof(flt.SublayerKey)},
			{"weight", 96, unsafe.Offsetof(flt.Weight)}, {"numFilterConditions", 112, unsafe.Offsetof(flt.NumFilterConditions)},
			{"filterCondition", 120, unsafe.Offsetof(flt.FilterConditions)}, {"action", 128, unsafe.Offsetof(flt.Action)},
			{"rawContext/providerContextKey", 152, unsafe.Offsetof(flt.Context)}, {"reserved", 168, unsafe.Offsetof(flt.Reserved)},
			{"filterId", 176, unsafe.Offsetof(flt.FilterID)}, {"effectiveWeight", 184, unsafe.Offsetof(flt.EffectiveWeight)}}},
		{"FWP_V4_ADDR_AND_MASK", unsafe.Sizeof(v4), 8, unsafe.Alignof(v4), 4, []off{{"mask", 4, unsafe.Offsetof(v4.Mask)}}},
		{"FWP_V6_ADDR_AND_MASK", unsafe.Sizeof(v6), 17, unsafe.Alignof(v6), 1, []off{{"prefixLength", 16, unsafe.Offsetof(v6.PrefixLength)}}},
	}
	for _, s := range sizes {
		if s.got != s.want {
			t.Errorf("%s: size %d, the header says %d", s.name, s.got, s.want)
		}
		if s.alignGot != s.alignWant {
			t.Errorf("%s: alignment %d, the header says %d", s.name, s.alignGot, s.alignWant)
		}
		for _, o := range s.offsetList {
			if o.got != o.want {
				t.Errorf("%s.%s: offset %d, the header says %d", s.name, o.field, o.got, o.want)
			}
		}
	}
	if unsafe.Sizeof(windows.GUID{}) != 16 {
		t.Error("GUID is not 16 bytes")
	}
}

// The memory rule: nothing the platform reads holds a Go pointer, so no store into it needs a write barrier.
func TestNativeTypesHoldNoGoPointers(t *testing.T) {
	var check func(path string, ty reflect.Type)
	check = func(path string, ty reflect.Type) {
		switch ty.Kind() {
		case reflect.Pointer, reflect.UnsafePointer, reflect.Slice, reflect.String, reflect.Map, reflect.Chan,
			reflect.Func, reflect.Interface:
			t.Errorf("%s is a %s: a Go pointer in memory the platform reads", path, ty.Kind())
		case reflect.Struct:
			for i := 0; i < ty.NumField(); i++ {
				check(path+"."+ty.Field(i).Name, ty.Field(i).Type)
			}
		case reflect.Array:
			check(path+"[]", ty.Elem())
		}
	}
	for _, v := range []any{fwpmDisplayData0{}, fwpmSession0{}, fwpByteBlob{}, fwpValue0{}, fwpmProvider0{}, fwpmSublayer0{},
		fwpmAction0{}, fwpmFilterCondition0{}, fwpmFilter0{}, fwpV4AddrAndMask{}, fwpV6AddrAndMask{}} {
		check(reflect.TypeOf(v).Name(), reflect.TypeOf(v))
	}
}

func TestArenaIsAlignedZeroedAndGrows(t *testing.T) {
	var a arena
	defer a.free()
	for i := 0; i < 2000; i++ {
		p, err := a.alloc(uintptr(1 + i%97))
		if err != nil {
			t.Fatal(err)
		}
		if p%8 != 0 {
			t.Fatalf("allocation %d at %#x is not 8-byte aligned", i, p)
		}
		b := unsafe.Slice((*byte)(addr(p)), 1+i%97)
		for j, c := range b {
			if c != 0 {
				t.Fatalf("allocation %d byte %d is not zero", i, j)
			}
			b[j] = 0xAA
		}
	}
	if len(a.chunks) < 2 {
		t.Error("the arena did not grow past its first chunk")
	}
	if p, err := a.alloc(3 * arenaChunk); err != nil || p%8 != 0 {
		t.Errorf("a block larger than a chunk: %#x, %v", p, err)
	}
}

func TestMarshalFilterBuildsTheDocumentedStructure(t *testing.T) {
	var a arena
	defer a.free()
	f := &filter{
		ID: wfpRuleKey(1, 2), Provider: wfpProviderKey, Layer: layerALEAuthConnectV4, Sublayer: wfpSublayerKey,
		Name: "NeroNet kill switch: x", Description: "NeroNet app", Weight: 60, Action: actionPermit, Persistent: true,
		Conditions: []*match{
			cond(fieldALEAppID, matchEqual, `\device\harddiskvolume3\x.exe`),
			cond(fieldIPLocalInterface, matchEqual, uint64(0x0006000000000000)),
			cond(fieldFlags, matchFlagsAllSet, conditionFlagIsLoopback),
			cond(fieldIPProtocol, matchEqual, ipProtoUDP),
			cond(fieldIPLocalPort, matchEqual, uint16(68)),
			cond(fieldIPRemoteAddress, matchEqual, netip.MustParsePrefix("172.16.0.0/12")),
			cond(fieldIPRemoteAddress, matchEqual, netip.MustParsePrefix("fc00::/7")),
			cond(fieldIPRemoteAddress, matchEqual, netip.MustParseAddr("203.0.113.9")),
			cond(fieldIPRemoteAddress, matchEqual, netip.MustParseAddr("2001:db8::9")),
		},
	}
	p, _, err := marshalFilter(&a, f)
	if err != nil {
		t.Fatal(err)
	}
	if p.Flags != filterFlagPersistent {
		t.Errorf("flags %#x, want persistent only", p.Flags)
	}
	if p.Action.Type != actionPermit || p.FilterKey != f.ID || p.LayerKey != f.Layer || p.SublayerKey != f.Sublayer {
		t.Errorf("keys or action wrong: %+v", p)
	}
	if got := *(*windows.GUID)(addr(p.ProviderKey)); got != wfpProviderKey {
		t.Errorf("provider key %v", got)
	}
	if p.Weight.Type != dataTypeUint64 || *(*uint64)(addr(p.Weight.Value)) != 60 {
		t.Errorf("weight %+v", p.Weight)
	}
	if got := windows.UTF16PtrToString((*uint16)(addr(p.DisplayData.Name))); got != f.Name {
		t.Errorf("name %q", got)
	}
	if p.NumFilterConditions != 9 {
		t.Fatalf("%d conditions", p.NumFilterConditions)
	}
	cs := unsafe.Slice((*fwpmFilterCondition0)(addr(p.FilterConditions)), 9)
	// The application id: a byte blob of UTF-16 with its terminator.
	blob := (*fwpByteBlob)(addr(cs[0].Value.Value))
	want := windows.StringToUTF16(`\device\harddiskvolume3\x.exe`)
	if cs[0].Value.Type != dataTypeByteBlob || blob.Size != uint32(2*len(want)) {
		t.Errorf("app id blob: type %d size %d, want size %d", cs[0].Value.Type, blob.Size, 2*len(want))
	}
	if got := unsafe.Slice((*uint16)(addr(blob.Data)), len(want)); !reflect.DeepEqual(got, want) {
		t.Error("app id blob content differs")
	}
	if cs[1].Value.Type != dataTypeUint64 || *(*uint64)(addr(cs[1].Value.Value)) != 0x0006000000000000 {
		t.Errorf("interface luid %+v", cs[1].Value)
	}
	if cs[2].MatchType != matchFlagsAllSet || cs[2].Value.Type != dataTypeUint32 || cs[2].Value.Value != 1 {
		t.Errorf("loopback flag %+v", cs[2])
	}
	if cs[3].Value.Type != dataTypeUint8 || cs[3].Value.Value != 17 {
		t.Errorf("protocol %+v", cs[3].Value)
	}
	if cs[4].Value.Type != dataTypeUint16 || cs[4].Value.Value != 68 {
		t.Errorf("port %+v", cs[4].Value)
	}
	m4 := (*fwpV4AddrAndMask)(addr(cs[5].Value.Value))
	if cs[5].Value.Type != dataTypeV4AddrMask || m4.Addr != 0xAC100000 || m4.Mask != 0xFFF00000 {
		t.Errorf("172.16.0.0/12 became %+v", m4)
	}
	m6 := (*fwpV6AddrAndMask)(addr(cs[6].Value.Value))
	if cs[6].Value.Type != dataTypeV6AddrMask || m6.PrefixLength != 7 || m6.Addr[0] != 0xfc {
		t.Errorf("fc00::/7 became %+v", m6)
	}
	if cs[7].Value.Type != dataTypeUint32 || cs[7].Value.Value != 0xCB007109 {
		t.Errorf("IPv4 address %+v", cs[7].Value)
	}
	a16 := unsafe.Slice((*byte)(addr(cs[8].Value.Value)), 16)
	if cs[8].Value.Type != dataTypeByteArray16 || a16[0] != 0x20 || a16[1] != 0x01 || a16[15] != 0x09 {
		t.Errorf("IPv6 address %+v", cs[8].Value)
	}
}

func TestMarshalHardBlockAndContainers(t *testing.T) {
	var a arena
	defer a.free()
	f := &filter{ID: wfpRuleKey(0, 7), Provider: wfpProviderKey, Layer: layerALEAuthConnectV6, Sublayer: wfpSublayerKey,
		Name: "n", Weight: weightBlock, Action: actionBlock, Hard: true, Persistent: true}
	p, _, err := marshalFilter(&a, f)
	if err != nil {
		t.Fatal(err)
	}
	if p.Flags != filterFlagPersistent|filterFlagClearAction || p.Action.Type != actionBlock || p.NumFilterConditions != 0 || p.FilterConditions != 0 {
		t.Errorf("hard block: %+v", p)
	}
	// An empty description is a null pointer, as the platform expects for "none".
	if p.DisplayData.Description != 0 {
		t.Error("an empty description is not a null pointer")
	}

	pp, err := marshalProvider(&a, wfpProviderKey, "p", "d", true)
	if err != nil {
		t.Fatal(err)
	}
	prov := (*fwpmProvider0)(addr(pp))
	if prov.Flags != providerFlagPersistent || prov.ProviderKey != wfpProviderKey || prov.ServiceName != 0 {
		t.Errorf("provider %+v", prov)
	}
	sp, err := marshalSublayer(&a, wfpSublayerKey, wfpProviderKey, "s", "d", true, 0xffff)
	if err != nil {
		t.Fatal(err)
	}
	sub := (*fwpmSublayer0)(addr(sp))
	if sub.Flags != sublayerFlagPersistent || sub.Weight != 0xffff || *(*windows.GUID)(addr(sub.ProviderKey)) != wfpProviderKey {
		t.Errorf("sublayer %+v", sub)
	}
	if _, _, err := marshalFilter(&a, &filter{Conditions: []*match{cond(fieldIPRemotePort, matchEqual, 1.5)}}); err == nil {
		t.Error("an unsupported Go type was accepted")
	}
}

// Marshalling in a loop with the collector running all the time: the arena memory is not the Go heap's, so
// nothing here may be moved, freed or scanned wrongly. (The platform itself is exercised by the stress step of
// the Windows workflow; this one needs no privilege.)
func TestMarshalUnderGCPressure(t *testing.T) {
	specs := wfpRules(Plan{DHCP: true, AllowLAN: true, TCP: []netip.AddrPort{netip.MustParseAddrPort("203.0.113.9:443")}}, `\device\x.exe`, 7, true)
	for i := 0; i < 3000; i++ {
		var a arena
		for j, sp := range specs {
			f := &filter{ID: wfpRuleKey(i%2, j), Provider: wfpProviderKey, Layer: sp.layer, Sublayer: wfpSublayerKey,
				Name: "x", Weight: sp.weight, Conditions: sp.conds, Action: actionPermit, Persistent: true}
			if _, _, err := marshalFilter(&a, f); err != nil {
				t.Fatal(err)
			}
		}
		if i%100 == 0 {
			runtime.GC()
		}
		a.free()
	}
}
