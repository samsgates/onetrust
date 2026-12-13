package assemble

import (
	"context"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"
)

// Sink is where finished rows go (ClickHouse in production, memory in tests).
type Sink interface {
	Insert(ctx context.Context, table string, rows []any) error
}

// Writer batches rows per table and flushes them every second or at 10,000 rows.
type Writer struct {
	sink    Sink
	log     *slog.Logger
	mu      sync.Mutex
	buf     map[string][]any
	pending atomic.Int64
	Written atomic.Int64
	Failed  atomic.Int64
	kick    chan struct{}
}

func NewWriter(s Sink, log *slog.Logger) *Writer {
	return &Writer{sink: s, log: log, buf: map[string][]any{}, kick: make(chan struct{}, 1)}
}

// Pending is the number of rows not yet written (used for back-pressure).
func (w *Writer) Pending() int64 { return w.pending.Load() }

func (w *Writer) Add(table string, rows ...any) {
	if len(rows) == 0 {
		return
	}
	w.mu.Lock()
	w.buf[table] = append(w.buf[table], rows...)
	w.pending.Add(int64(len(rows)))
	n := len(w.buf[table])
	w.mu.Unlock()
	if n >= 10_000 {
		select {
		case w.kick <- struct{}{}:
		default:
		}
	}
}

const maxInsertChunk = 10_000

// Flush writes everything buffered now in bounded chunks.
func (w *Writer) Flush(ctx context.Context) {
	w.mu.Lock()
	batch := w.buf
	w.buf = map[string][]any{}
	w.mu.Unlock()
	for table, rows := range batch {
		for i := 0; i < len(rows); i += maxInsertChunk {
			j := min(i+maxInsertChunk, len(rows))
			chunk := rows[i:j]
			if err := w.sink.Insert(ctx, table, chunk); err != nil {
				w.Failed.Add(int64(len(chunk)))
				w.log.Error("telemetry insert failed", "table", table, "rows", len(chunk), "error", err)
			} else {
				w.Written.Add(int64(len(chunk)))
			}
			w.pending.Add(-int64(len(chunk)))
		}
	}
}

func (w *Writer) Run(ctx context.Context) {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			fctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			w.Flush(fctx)
			cancel()
			return
		case <-t.C:
			w.Flush(ctx)
		case <-w.kick:
			w.Flush(ctx)
		}
	}
}
