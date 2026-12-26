package control

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"
)

// The contract refuses a field it does not know, so a server that went back a version refuses the whole heartbeat of a
// node that did not, and with it the way revocations arrive. testdata holds the contract of a release that servers run.
// Whatever a node can say today is said to it here: a report added later without an entry in the list of
// SendHeartbeatWithPosture fails this test.
func TestAServerThatWentBackStillHearsEverythingItKnows(t *testing.T) {
	raw, err := os.ReadFile("testdata/HeartbeatRequest.before.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var schema map[string]any
	if err := json.Unmarshal(raw, &schema); err != nil {
		t.Fatal(err)
	}
	var full HeartbeatRequest
	fill(reflect.ValueOf(&full).Elem())
	if unknown := unknownFields(schema, schema, asJSON(t, full), ""); len(unknown) == 0 {
		t.Fatal("the contract of before knows everything: replace it by a newer one, or this test shows nothing")
	}

	var heard any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&heard)
		if unknown := unknownFields(schema, schema, heard, ""); len(unknown) > 0 {
			http.Error(w, `{"error":"must NOT have additional properties"}`, http.StatusBadRequest)
			return
		}
		_, _ = w.Write([]byte(`{"success":true,"is_quarantined":true}`))
	}))
	defer srv.Close()
	wakes := full.LANShares[0].Wakes
	resp, err := NewClient(srv.URL).SendHeartbeatWithPosture(context.Background(), "n", nil, 0, 0, 0, 0, false, nil, func(r *HeartbeatRequest) {
		*r = full
	})
	if err != nil || !resp.IsQuarantined {
		t.Fatalf("answer %+v, %v; it still did not know %v", resp, err, unknownFields(schema, schema, heard, ""))
	}
	if shares, _ := heard.(map[string]any)["lan_shares"].([]any); len(shares) != 1 {
		t.Errorf("the state of the shares was lost: %v", heard)
	}
	if !wakes || !full.LANShares[0].Wakes {
		t.Error("the node's own list was changed")
	}
}

func asJSON(t *testing.T, v any) (out any) {
	t.Helper()
	raw, err := json.Marshal(v)
	if err == nil {
		err = json.Unmarshal(raw, &out)
	}
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// fill gives every field a value, so that nothing is left out as empty.
func fill(v reflect.Value) {
	switch v.Kind() {
	case reflect.Pointer:
		v.Set(reflect.New(v.Type().Elem()))
		fill(v.Elem())
	case reflect.Struct:
		for i := range v.NumField() {
			if v.Field(i).CanSet() {
				fill(v.Field(i))
			}
		}
	case reflect.Slice:
		v.Set(reflect.MakeSlice(v.Type(), 1, 1))
		fill(v.Index(0))
	case reflect.Map:
		v.Set(reflect.MakeMap(v.Type()))
	case reflect.String:
		v.SetString("x")
	case reflect.Bool:
		v.SetBool(true)
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		v.SetInt(1)
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		v.SetUint(1)
	case reflect.Float32, reflect.Float64:
		v.SetFloat(1)
	}
}

// unknownFields are those that a schema with additionalProperties false does not name.
func unknownFields(root, schema map[string]any, value any, at string) (unknown []string) {
	if ref, ok := schema["$ref"].(string); ok {
		schema = root["$defs"].(map[string]any)[strings.TrimPrefix(ref, "#/$defs/")].(map[string]any)
	}
	switch value := value.(type) {
	case []any:
		items, _ := schema["items"].(map[string]any)
		for _, one := range value {
			unknown = append(unknown, unknownFields(root, items, one, at+"[]")...)
		}
	case map[string]any:
		known, _ := schema["properties"].(map[string]any)
		for name, one := range value {
			if next, ok := known[name].(map[string]any); ok {
				unknown = append(unknown, unknownFields(root, next, one, at+"."+name)...)
			} else if schema["additionalProperties"] == false {
				unknown = append(unknown, at+"."+name)
			}
		}
	}
	return unknown
}
