//go:build !unix

package meshnode

func hasGroup(string, int) bool { return false }
