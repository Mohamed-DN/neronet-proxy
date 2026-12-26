//go:build android || ios || !(linux || windows || darwin)

package portmap

// defaultRoutes finds nothing: Android lets no app read the routes, and a phone is mostly the end that opens no port.
func defaultRoutes() ([]link, error) { return nil, ErrNoRouter }
