package flowtable

import (
	"math/rand"
	"net/netip"
	"strconv"
	"testing"
	"time"
)

var (
	start = time.Unix(1_000_000, 0)
	one   = netip.MustParseAddr("100.64.0.1")
	two   = netip.MustParseAddr("100.64.0.2")
	three = netip.MustParseAddr("100.64.0.3")
)

func at(s int) time.Time { return start.Add(time.Duration(s) * time.Second) }

func TestAFlowLivesUntilItExpiresAndARefreshExtendsIt(t *testing.T) {
	tab := New[int](10)
	tab.Put(1, one, at(0), at(10), 0)
	if !tab.Live(1, at(9)) || tab.Live(1, at(10)) || tab.Live(2, at(0)) {
		t.Fatal("wrong before the refresh")
	}
	tab.Put(1, one, at(9), at(19), 0)
	if !tab.Live(1, at(18)) || tab.Len() != 1 {
		t.Fatal("the refresh did not extend it")
	}
}

func TestAFullTableTakesFromTheOwnerWithTheMost(t *testing.T) {
	tab := New[int](6)
	tab.Put(100, two, at(0), at(100), 0)
	tab.Put(101, two, at(0), at(100), 0)
	for i := 1; i <= 4; i++ {
		tab.Put(i, one, at(i), at(100), 0)
	}
	tab.Put(1, one, at(5), at(100), 0) // refreshed, so 2 is now the oldest of the largest
	tab.Put(200, three, at(5), at(100), 0)
	for key, want := range map[int]bool{1: true, 2: false, 100: true, 101: true, 200: true} {
		if tab.Live(key, at(6)) != want {
			t.Errorf("flow %d: live = %v, want %v", key, !want, want)
		}
	}
}

func TestExpiredFlowsAreTakenAwayWhileTheTableIsUsed(t *testing.T) {
	tab := New[int](1000)
	for i := range 400 {
		tab.Put(i, one, at(0), at(10), 0)
	}
	for i := range 100 {
		tab.Put(1000+i, two, at(20), at(30), 0)
	}
	if tab.Len() != 100 {
		t.Fatalf("%d flows held, want the 100 live ones", tab.Len())
	}
}

// The chains and the map must agree after any sequence of operations.
func TestTheChainsStayConsistent(t *testing.T) {
	random := rand.New(rand.NewSource(1))
	owners := []netip.Addr{one, two, three}
	tab := New[int](50)
	for step := range 20000 {
		tab.Put(random.Intn(120), owners[random.Intn(3)], at(step/10), at(step/10+random.Intn(8)), 0)
		if step%997 == 0 {
			tab.Keep(func(key int, _ time.Time) bool { return key%5 != 0 })
		}
		if step%50 != 0 {
			continue
		}
		total := 0
		for owner, c := range tab.owners {
			n := 0
			for e := c.oldest; e != nil; e = e.links[inOwner].newer {
				if e.owner != owner || tab.flows[e.key] != e {
					t.Fatalf("step %d: a flow is in the wrong chain", step)
				}
				n++
			}
			if n != c.n || n == 0 {
				t.Fatalf("step %d: owner chain holds %d, counts %d", step, n, c.n)
			}
			total += n
		}
		n := 0
		for e := tab.all.newest; e != nil; e = e.links[inAll].older {
			n++
		}
		if n != total || n != tab.Len() || n != tab.all.n || n > 50 {
			t.Fatalf("step %d: %d in the chain, %d by owner, %d in the map, %d counted", step, n, total, tab.Len(), tab.all.n)
		}
	}
}

func BenchmarkPut(b *testing.B) {
	for _, held := range []int{1, 1000, 60000} {
		b.Run(strconv.Itoa(held), func(b *testing.B) {
			tab := New[int](DefaultMax)
			for i := range held {
				tab.Put(i, one, at(0), at(1000), 0)
			}
			for i := 0; b.Loop(); i++ {
				tab.Put(i%held, one, at(1), at(1000), 0)
			}
		})
	}
}
