//go:build js && wasm

package app

import (
	"errors"
	"strconv"
	"syscall/js"

	enc "github.com/named-data/ndnd/std/encoding"
	"github.com/named-data/ndnd/std/ndn"
	ndn_sync "github.com/named-data/ndnd/std/sync"
)

// diagEvent forwards a structured diagnostics event to the optional JS hook
// globalThis._ownly_diag_event. It is observation only: when the hook is not
// installed nothing happens, and failures never affect sync.
func diagEvent(stage string, fields map[string]any) {
	defer func() { _ = recover() }()

	fn := js.Global().Get("_ownly_diag_event")
	if fn.Type() != js.TypeFunction {
		return
	}

	evt := make(map[string]any, len(fields)+1)
	for k, v := range fields {
		evt[k] = v
	}
	evt["stage"] = stage
	fn.Invoke(js.ValueOf(evt))
}

// diagU64 formats wide NDN integers as decimal strings (JS numbers lose precision).
func diagU64(v uint64) string {
	return strconv.FormatUint(v, 10)
}

// diagPubFields identifies an ALO publication exactly.
func diagPubFields(group enc.Name, pub ndn_sync.SvsPub) map[string]any {
	fields := map[string]any{
		"group":     group.String(),
		"publisher": pub.Publisher.String(),
		"boot_time": diagU64(pub.BootTime),
		"seq_num":   diagU64(pub.SeqNum),
	}
	// Exact fetched Data name only; never reconstructed (absent for entries
	// unpacked from a snapshot, whose name is reported as snapshot_data_name).
	if len(pub.DataName) > 0 {
		fields["data_name"] = pub.DataName.String()
	}
	return fields
}

// diagFetchResult records one completed object fetch. The requested name is
// what the app asked for; data_name is the resolved (versioned) name, if any.
// Retries are not inferred: each attempt that reaches this wrapper is logged.
func diagFetchResult(requested string, resolved enc.Name, err error) {
	fields := map[string]any{"name": requested, "result": "ok"}
	if len(resolved) > 0 {
		fields["data_name"] = resolved.String()
	}
	if err != nil {
		fields["result"] = diagErrClass(err)
		fields["error"] = err.Error()
	}
	diagEvent("fetch_result", fields)
}

// diagErrClass maps ndnd sentinel errors (wrapped with %w) to a stable class.
func diagErrClass(err error) string {
	for _, c := range []struct {
		err   error
		class string
	}{
		{ndn.ErrCancelled, "cancelled"},
		{ndn.ErrDeadlineExceed, "timeout"},
		{ndn.ErrSecurity, "security"},
		{ndn.ErrProtocol, "protocol"},
		{ndn.ErrNetwork, "network"},
	} {
		if errors.Is(err, c.err) {
			return c.class
		}
	}
	return "other"
}
