// Package assemble groups spans into agent runs, attributes them, meters cost, applies
// sampling and content rules, and hands rows to the writer. Runs are computed from every
// span before sampling, so totals stay exact (FR-TEL-08).
package assemble

import (
	"context"
	"hash/fnv"
	"log/slog"
	"math"
	"sort"
	"sync"
	"time"
	"unicode/utf8"

	"platform/ingest/internal/directory"
	"platform/ingest/internal/mapper"
	"platform/ingest/internal/redact"
)

const (
	maxSpansPerTrace = 10_000
	maxSeenBuffered  = 100_000
)

type trace struct {
	tenantID  string
	spans     []mapper.Span
	creds     []*directory.Agent // agent authenticated by key for each span's batch (nil when none)
	firstSeen time.Time
	lastSeen  time.Time
	rootSeen  bool
}

type doneEntry struct {
	at      time.Time
	runID   string
	agent   *directory.Agent
	sampled bool
}

type seenInfo struct {
	last time.Time
	env  string
}

type Assembler struct {
	Dir     *directory.Directory
	W       *Writer
	Log     *slog.Logger
	Settle  time.Duration // wait after the root span for stragglers
	MaxAge  time.Duration // finalize incomplete traces after this
	MaxOpen int
	Now     func() time.Time
	mu      sync.Mutex
	open    map[string]*trace
	done    map[string]doneEntry // recently finalized traces: late spans are stored under the same run
	seenMu  sync.Mutex
	seen    map[string]map[string]seenInfo
}

func New(dir *directory.Directory, w *Writer, log *slog.Logger) *Assembler {
	return &Assembler{Dir: dir, W: w, Log: log, Settle: 3 * time.Second, MaxAge: 2 * time.Minute, MaxOpen: 200_000, Now: time.Now,
		open: map[string]*trace{}, done: map[string]doneEntry{}, seen: map[string]map[string]seenInfo{}}
}

type lateBatch struct {
	entry doneEntry
	spans []mapper.Span
}

// Add accepts mapped spans for a tenant. forced is the agent authenticated by key, if any.
func (a *Assembler) Add(tenantID string, forced *directory.Agent, spans []mapper.Span) {
	now := a.Now()
	lateByTrace := map[string]*lateBatch{}
	var overflow []*trace
	a.mu.Lock()
	for _, s := range spans {
		if s.TraceID == "" {
			continue
		}
		k := tenantID + "/" + s.TraceID
		if de, finished := a.done[k]; finished {
			lb := lateByTrace[s.TraceID]
			if lb == nil {
				lb = &lateBatch{entry: de}
				lateByTrace[s.TraceID] = lb
			}
			lb.spans = append(lb.spans, s)
			continue
		}
		t := a.open[k]
		if t == nil {
			t = &trace{tenantID: tenantID, firstSeen: now}
			a.open[k] = t
		}
		t.spans = append(t.spans, s)
		t.creds = append(t.creds, forced)
		t.lastSeen = now
		if s.ParentSpanID == "" {
			t.rootSeen = true
		}
		if len(t.spans) >= maxSpansPerTrace {
			delete(a.open, k)
			a.done[k] = doneEntry{at: now}
			overflow = append(overflow, t)
		}
	}
	over := len(a.open) - a.MaxOpen
	a.mu.Unlock()
	for _, t := range overflow {
		a.finalize(t)
	}
	for _, lb := range lateByTrace {
		a.writeLate(tenantID, forced, lb.entry, lb.spans)
	}
	if over > 0 {
		a.Sweep(true)
	}
}

// Sweep finalizes traces that are complete (or too old). force finalizes the oldest when over capacity.
func (a *Assembler) Sweep(force bool) int {
	now := a.Now()
	var ready []*trace
	a.mu.Lock()
	for k, t := range a.open {
		if (t.rootSeen && now.Sub(t.lastSeen) >= a.Settle) || now.Sub(t.firstSeen) >= a.MaxAge {
			ready = append(ready, t)
			delete(a.open, k)
			a.done[k] = doneEntry{at: now}
		}
	}
	if force && len(a.open) > a.MaxOpen {
		type kv struct {
			k string
			t *trace
		}
		all := make([]kv, 0, len(a.open))
		for k, t := range a.open {
			all = append(all, kv{k, t})
		}
		sort.Slice(all, func(i, j int) bool { return all[i].t.firstSeen.Before(all[j].t.firstSeen) })
		// Evict down to 90% of MaxOpen so subsequent Add() calls do not re-sort on every trace.
		target := a.MaxOpen - max(a.MaxOpen/10, 1)
		if target < 0 {
			target = 0
		}
		evict := len(all) - target
		for _, e := range all[:evict] {
			ready = append(ready, e.t)
			delete(a.open, e.k)
			a.done[e.k] = doneEntry{at: now}
		}
	}
	for k, de := range a.done {
		if now.Sub(de.at) > 10*time.Minute {
			delete(a.done, k)
		}
	}
	maxDone := max(a.MaxOpen, 10_000)
	if len(a.done) > maxDone {
		type dk struct {
			k  string
			at time.Time
		}
		entries := make([]dk, 0, len(a.done))
		for k, de := range a.done {
			entries = append(entries, dk{k, de.at})
		}
		sort.Slice(entries, func(i, j int) bool { return entries[i].at.Before(entries[j].at) })
		for _, e := range entries[:len(entries)-maxDone] {
			delete(a.done, e.k)
		}
	}
	a.mu.Unlock()
	for _, t := range ready {
		a.finalize(t)
	}
	return len(ready)
}

// FlushAll finalizes every open trace (shutdown).
func (a *Assembler) FlushAll() {
	a.mu.Lock()
	all := a.open
	a.open = map[string]*trace{}
	a.mu.Unlock()
	for _, t := range all {
		a.finalize(t)
	}
}

func (a *Assembler) Run(ctx context.Context) {
	t := time.NewTicker(time.Second)
	s := time.NewTicker(30 * time.Second)
	defer t.Stop()
	defer s.Stop()
	for {
		select {
		case <-ctx.Done():
			a.FlushAll()
			sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			a.reportSeen(sctx)
			cancel()
			return
		case <-t.C:
			a.Sweep(false)
		case <-s.C:
			a.reportSeen(ctx)
		}
	}
}

var (
	minCHTime = time.Date(1970, 1, 1, 0, 0, 0, 0, time.UTC)
	maxCHTime = time.Date(2299, 12, 31, 23, 59, 59, 0, time.UTC)
)

func safeTime(nano uint64, fallback time.Time) time.Time {
	if nano == 0 || nano > math.MaxInt64 {
		return fallback.UTC()
	}
	t := time.Unix(0, int64(nano)).UTC()
	if t.Before(minCHTime) || t.After(maxCHTime) {
		return fallback.UTC()
	}
	return t
}

func ts3(nano uint64, fallback time.Time) string {
	return safeTime(nano, fallback).Format("2006-01-02 15:04:05.000")
}
func ts6(nano uint64, fallback time.Time) string {
	return safeTime(nano, fallback).Format("2006-01-02 15:04:05.000000")
}

func satAdd(a, b uint64) uint64 {
	if a > math.MaxUint64-b {
		return math.MaxUint64
	}
	return a + b
}

func clampDurMS(start, end uint64) uint64 {
	if start == 0 || end <= start {
		return 0
	}
	d := (end - start) / 1_000_000
	if d > math.MaxUint32 {
		return math.MaxUint32
	}
	return d
}

func sampled(traceID string, rate float64) bool {
	if rate >= 1 {
		return true
	}
	if rate <= 0 {
		return false
	}
	h := fnv.New32a()
	_, _ = h.Write([]byte(traceID))
	return float64(h.Sum32()%10000) < rate*10000
}

func (a *Assembler) resolve(t *directory.Tenant, forced *directory.Agent, spans []mapper.Span) (*directory.Agent, string) {
	if forced != nil {
		return forced, "explicit"
	}
	if t == nil {
		return nil, "unattributed"
	}
	// Prefer the root span's hints, then any span.
	ordered := make([]mapper.Span, 0, len(spans))
	for _, s := range spans {
		if s.ParentSpanID == "" {
			ordered = append([]mapper.Span{s}, ordered...)
		} else {
			ordered = append(ordered, s)
		}
	}
	best, method := (*directory.Agent)(nil), "unattributed"
	rank := map[string]int{"explicit": 0, "platform_id": 1, "identity": 2, "fingerprint": 3, "unattributed": 4}
	for _, s := range ordered {
		ag, m := t.Attribute(directory.Hints{AgentRef: s.AgentRef, Identity: s.Identity, Endpoint: s.Endpoint, Service: s.Service})
		if ag != nil && rank[m] < rank[method] {
			best, method = ag, m
			if m == "explicit" {
				break
			}
		}
	}
	return best, method
}

// rootCredOf finds the credential of the trace's actual root span (or earliest orphan span),
// preventing out-of-order sub-agent span arrival from hijacking root attribution.
func rootCredOf(t *trace) *directory.Agent {
	byID := make(map[string]bool, len(t.spans))
	for _, s := range t.spans {
		byID[s.SpanID] = true
	}
	rootIdx := -1
	for i, s := range t.spans {
		if s.ParentSpanID == "" {
			if rootIdx == -1 || (s.StartNano > 0 && (t.spans[rootIdx].StartNano == 0 || s.StartNano < t.spans[rootIdx].StartNano)) {
				rootIdx = i
			}
		}
	}
	if rootIdx >= 0 {
		return t.creds[rootIdx]
	}
	// No root span arrived: pick the earliest orphan span.
	for i, s := range t.spans {
		if !byID[s.ParentSpanID] {
			if rootIdx == -1 || (s.StartNano > 0 && (t.spans[rootIdx].StartNano == 0 || s.StartNano < t.spans[rootIdx].StartNano)) {
				rootIdx = i
			}
		}
	}
	if rootIdx >= 0 {
		return t.creds[rootIdx]
	}
	if len(t.creds) > 0 {
		return t.creds[0]
	}
	return nil
}

func (a *Assembler) finalize(t *trace) {
	if len(t.spans) == 0 {
		return
	}
	now := a.Now().UTC()
	dir := a.Dir.Tenant(t.tenantID)
	agent, method := a.resolve(dir, rootCredOf(t), t.spans)
	if agent == nil {
		rows := make([]any, 0, len(t.spans))
		for _, s := range t.spans {
			rows = append(rows, map[string]any{"tenant_id": t.tenantID, "ts": ts3(s.StartNano, now), "service_name": s.Service, "platform": s.Platform,
				"fingerprint": firstNonEmpty(s.Endpoint, s.Service), "trace_id": s.TraceID, "attributes": trimAttrs(s.Attributes, 40)})
		}
		a.W.Add("unattributed", rows...)
		return
	}
	// Multi-agent systems: attribute every span to the agent that produced it and split the
	// trace into one run per (delegating agent, sub-agent), so sub-agent tokens and cost are
	// not booked to the orchestrator. A single-agent trace yields one run as before.
	segs := a.segments(dir, t, agent)
	rootSeg := segs[0]
	run := a.buildRun(t, dir, agent, method, rootSeg.spans)
	runID := run["run_id"].(string)
	// The orchestrator's run spans the whole trace (excluding unlinked spoofed segments).
	var start, end uint64
	for _, sg := range segs {
		if sg.standalone {
			continue
		}
		for _, s := range sg.spans {
			if s.StartNano > 0 && (start == 0 || s.StartNano < start) {
				start = s.StartNano
			}
			if s.EndNano > end {
				end = s.EndNano
			}
		}
	}
	if start == 0 && end > 0 {
		start = end
	}
	if end == 0 && start > 0 {
		end = start
	}
	run["start_ts"], run["end_ts"] = ts3(start, now), ts3(end, now)
	run["duration_ms"] = clampDurMS(start, end)
	run["end_ts_time"] = safeTime(end, now)
	byIdx := map[int]string{}
	for _, i := range rootSeg.idx {
		byIdx[i] = runID
	}
	var subRuns []map[string]any
	var standaloneRuns []map[string]any
	delegated := 0.0
	anySubErr := false
	for _, sg := range segs[1:] {
		if sg.standalone {
			sr := a.buildRun(t, dir, sg.agent, "explicit", sg.spans)
			srID := runID + "/independent/" + firstNonEmpty(sg.agent.Slug, sg.agent.AgentID)
			sr["run_id"] = srID
			for _, i := range sg.idx {
				byIdx[i] = srID
			}
			standaloneRuns = append(standaloneRuns, sr)
			continue
		}
		sub := a.buildRun(t, dir, sg.agent, "delegated", sg.spans)
		subID := runID + "/" + firstNonEmpty(sg.parent.Slug, sg.parent.AgentID) + ">" + firstNonEmpty(sg.agent.Slug, sg.agent.AgentID)
		sub["run_id"] = subID
		sub["parent_agent_id"], sub["root_agent_id"], sub["root_run_id"], sub["delegation_depth"] = sg.parent.AgentID, agent.AgentID, runID, min(sg.depth, 255)
		delegated += sub["cost"].(float64)
		if sub["status"] == "error" {
			anySubErr = true
		}
		for _, i := range sg.idx {
			byIdx[i] = subID
		}
		subRuns = append(subRuns, sub)
	}
	keep := run["sampled"] == 1 || anySubErr
	sampledFlag := boolInt(keep)
	run["sampled"] = sampledFlag
	for _, sub := range subRuns {
		sub["sampled"] = sampledFlag
	}
	run["root_agent_id"], run["root_run_id"] = agent.AgentID, runID
	// Every run in the trace belongs to the trace's conversation (session), if it names one.
	sess, user := traceSession(t.spans)
	for _, r := range append(append([]map[string]any{run}, subRuns...), standaloneRuns...) {
		r["session_id"], r["user_id"] = sess, user
	}
	run["delegated_cost"], run["sub_agent_runs"] = round6(delegated), len(subRuns)
	// Record finalized metadata for late-arriving spans.
	a.mu.Lock()
	k := t.tenantID + "/" + t.spans[0].TraceID
	if de, ok := a.done[k]; ok {
		de.runID, de.agent, de.sampled = runID, agent, keep
		a.done[k] = de
	}
	a.mu.Unlock()
	allRuns := make([]map[string]any, 0, 1+len(subRuns)+len(standaloneRuns))
	allRuns = append(allRuns, run)
	allRuns = append(allRuns, subRuns...)
	allRuns = append(allRuns, standaloneRuns...)
	for _, r := range allRuns {
		endAt := r["end_ts_time"].(time.Time)
		delete(r, "end_ts_time")
		a.markSeen(t.tenantID, r["agent_id"].(string), endAt, r["environment"].(string))
		a.W.Add("runs", r)
	}
	if keep {
		owners := make([]*directory.Agent, len(t.spans))
		runs := make([]string, len(t.spans))
		for _, sg := range segs {
			for _, i := range sg.idx {
				owners[i], runs[i] = sg.agent, byIdx[i]
			}
		}
		a.W.Add("spans", a.spanRowsFor(t.tenantID, owners, runs, dir, t.spans)...)
	}
}

// segment is the part of a trace one agent produced for one delegating agent.
type segment struct {
	agent, parent *directory.Agent
	depth         int
	standalone    bool
	idx           []int
	spans         []mapper.Span
}

// segments attributes each span to an agent and groups the spans by (delegating agent, agent).
// The first segment is always the root agent's own work (possibly empty of spans).
//
// A span belongs to the agent named on the span itself; otherwise to its parent span's agent
// when both come from the same process; otherwise (a span from another process, such as a
// sub-agent service continuing the trace) to the agent its resource or credential names.
// A credential (agent key) may only attribute spans to itself and its registered sub-agents.
func (a *Assembler) segments(dir *directory.Tenant, t *trace, root *directory.Agent) []*segment {
	spans := t.spans
	byID := make(map[string]int, len(spans))
	for i := range spans {
		byID[spans[i].SpanID] = i
	}
	owner := make([]*directory.Agent, len(spans))
	parentOf := make([]*directory.Agent, len(spans)) // delegating agent of the span's segment, nil for the root segment
	depth := make([]int, len(spans))
	unverified := make([]bool, len(spans))
	state := make([]uint8, len(spans)) // 0 new, 1 visiting, 2 done
	allowed := func(cred, cand *directory.Agent) bool {
		return cand != nil && (cred == nil || cand == cred || dir.Delegates(cred, cand))
	}
	hint := func(s mapper.Span, own bool) *directory.Agent {
		if dir == nil {
			return nil
		}
		if own {
			if s.OwnAgentRef == "" {
				return nil
			}
			ag, _ := dir.Attribute(directory.Hints{AgentRef: s.OwnAgentRef})
			return ag
		}
		ag, m := dir.Attribute(directory.Hints{AgentRef: s.AgentRef, Identity: s.Identity, Endpoint: s.Endpoint, Service: s.Service})
		if m == "fingerprint" {
			return nil // a shared endpoint or service name does not identify a sub-agent
		}
		return ag
	}
	var visit func(i int)
	visit = func(i int) {
		if state[i] == 2 {
			return
		}
		s, cred := spans[i], t.creds[i]
		p, hasParent := -1, false
		if s.ParentSpanID != "" {
			if j, ok := byID[s.ParentSpanID]; ok && j != i {
				p, hasParent = j, true
			}
		}
		state[i] = 1
		if hasParent && state[p] == 1 { // malformed parent loop
			hasParent = false
		}
		if hasParent {
			visit(p)
		}
		var ag *directory.Agent
		if c := hint(s, true); allowed(cred, c) {
			ag = c
		} else if hasParent && spans[p].ResourceKey == s.ResourceKey && t.creds[p] == cred {
			ag = owner[p]
		} else if c := hint(s, false); allowed(cred, c) {
			ag = c
		} else if cred != nil && (!hasParent || t.creds[p] != cred) {
			ag = cred
		} else if hasParent {
			ag = owner[p]
		} else {
			ag = root
		}
		owner[i] = ag
		switch {
		case hasParent && owner[p] == ag:
			parentOf[i], depth[i], unverified[i] = parentOf[p], depth[p], unverified[p]
		case hasParent:
			// Verify registered delegation when a differently-authenticated agent claims a parent span.
			if cred != nil && t.creds[p] != cred && dir != nil && !dir.Delegates(owner[p], ag) {
				unverified[i] = true
			} else {
				parentOf[i], depth[i] = owner[p], depth[p]+1
			}
		case ag != root:
			// The delegating span is not in the trace: use the parent the span names, else the root.
			par := root
			if dir != nil && s.ParentAgentRef != "" {
				if pa, _ := dir.Attribute(directory.Hints{AgentRef: s.ParentAgentRef}); pa != nil && pa != ag {
					par = pa
				}
			}
			if cred != nil && dir != nil && !dir.Delegates(par, ag) {
				unverified[i] = true
			} else {
				parentOf[i], depth[i] = par, 1
			}
		}
		state[i] = 2
	}
	for i := range spans {
		visit(i)
	}
	segs := []*segment{{agent: root}}
	index := map[string]*segment{}
	for i, s := range spans {
		if unverified[i] {
			k := "standalone>" + owner[i].AgentID
			sg := index[k]
			if sg == nil {
				sg = &segment{agent: owner[i], standalone: true}
				index[k] = sg
				segs = append(segs, sg)
			}
			sg.idx = append(sg.idx, i)
			sg.spans = append(sg.spans, s)
			continue
		}
		if parentOf[i] == nil && owner[i] == root {
			segs[0].idx = append(segs[0].idx, i)
			segs[0].spans = append(segs[0].spans, s)
			continue
		}
		par := parentOf[i]
		if par == nil {
			par = root
		}
		k := par.AgentID + ">" + owner[i].AgentID
		sg := index[k]
		if sg == nil {
			sg = &segment{agent: owner[i], parent: par, depth: max(depth[i], 1)}
			index[k] = sg
			segs = append(segs, sg)
		}
		sg.idx = append(sg.idx, i)
		sg.spans = append(sg.spans, s)
	}
	if len(segs[0].spans) == 0 {
		// Only sub-agent spans were seen (for example the orchestrator's own spans were sampled
		// out upstream): keep an empty root run so the trace still has one top-level run.
		segs[0].spans = []mapper.Span{{TraceID: spans[0].TraceID, StartNano: spans[0].StartNano, EndNano: spans[0].EndNano, Status: "ok", Kind: "agent"}}
	}
	return segs
}

func firstNonEmpty(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}

func trimAttrs(m map[string]string, n int) map[string]string {
	if len(m) <= n {
		return m
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := map[string]string{}
	for _, k := range keys[:n] {
		out[k] = m[k]
	}
	return out
}

func (a *Assembler) buildRun(t *trace, dir *directory.Tenant, agent *directory.Agent, method string, spans []mapper.Span) map[string]any {
	byID := map[string]*mapper.Span{}
	for i := range spans {
		byID[spans[i].SpanID] = &spans[i]
	}
	var root *mapper.Span
	for i := range spans {
		if spans[i].ParentSpanID == "" || byID[spans[i].ParentSpanID] == nil {
			if root == nil || spans[i].StartNano < root.StartNano {
				root = &spans[i]
			}
		}
	}
	now := a.Now().UTC()
	var start, end uint64
	var inLLM, outLLM, inAll, outAll uint64
	var cost float64
	toolCalls, llmCalls := 0, 0
	provCount, modelCount := map[string]int{}, map[string]int{}
	status, errType := "ok", ""
	anyErr := false
	outcome, exp, variant, env, semconv := "", "", "", "", ""
	var quality *float64
	hitl := 0
	for _, s := range spans {
		if s.StartNano > 0 && (start == 0 || s.StartNano < start) {
			start = s.StartNano
		}
		if s.EndNano > end {
			end = s.EndNano
		}
		if s.Status == "error" {
			anyErr = true
			if errType == "" {
				errType = s.StatusMessage
			}
		}
		inAll = satAdd(inAll, s.InputTokens)
		outAll = satAdd(outAll, s.OutputTokens)
		switch s.Kind {
		case "llm":
			llmCalls++
			inLLM = satAdd(inLLM, s.InputTokens)
			outLLM = satAdd(outLLM, s.OutputTokens)
			if dir != nil {
				cost += dir.CostFor(s.Provider, s.Model, s.InputTokens, s.OutputTokens)
			}
			if s.Provider != "" {
				provCount[s.Provider]++
			}
			if s.Model != "" {
				modelCount[s.Model]++
			}
		case "tool":
			toolCalls++
		}
		outcome = firstNonEmpty(outcome, s.OutcomeRef)
		exp = firstNonEmpty(exp, s.Experiment)
		variant = firstNonEmpty(variant, s.Variant)
		env = firstNonEmpty(env, s.Environment)
		semconv = mergeSemconv(semconv, nonNone(s.Semconv))
		if quality == nil && s.Quality != nil {
			quality = s.Quality
		}
		if s.HITL {
			hitl = 1
		}
	}
	if start == 0 && end > 0 {
		start = end
	}
	if end == 0 && start > 0 {
		end = start
	}
	if root != nil && root.Status == "error" {
		status, errType = "error", firstNonEmpty(root.StatusMessage, errType)
	} else if root == nil && anyErr {
		status = "error"
	} else {
		errType = ""
	}
	in, out := inLLM, outLLM
	if llmCalls == 0 {
		in, out = inAll, outAll
		if dir != nil {
			for _, s := range spans {
				cost += dir.CostFor(s.Provider, s.Model, s.InputTokens, s.OutputTokens)
			}
		}
	}
	runID := spans[0].TraceID
	if root != nil && root.RunRef != "" {
		runID = root.RunRef
	}
	depth := maxDepth(spans, byID)
	dur := clampDurMS(start, end)
	platform := agent.Platform
	if platform == "" && root != nil {
		platform = root.Platform
	}
	run := map[string]any{
		"tenant_id": t.tenantID, "agent_id": agent.AgentID, "run_id": runID, "trace_id": spans[0].TraceID,
		"start_ts": ts3(start, now), "end_ts": ts3(end, now), "duration_ms": dur, "status": status, "error_type": errType,
		"platform": platform, "environment": env, "provider": top(provCount), "model": top(modelCount),
		"input_tokens": in, "output_tokens": out, "total_tokens": satAdd(in, out), "cost": round6(cost),
		"tool_calls": toolCalls, "llm_calls": llmCalls, "max_depth": depth, "outcome_ref": outcome,
		"quality_score": quality, "hitl": hitl, "attribution": method, "experiment_key": exp, "variant": variant,
		"sampled": boolInt(status == "error" || sampled(spans[0].TraceID, float64(agent.SamplingRate))), "semconv_version": mapper.Version + "/" + firstNonEmpty(semconv, "none"),
		"end_ts_time":     safeTime(end, now),
		"parent_agent_id": "", "root_agent_id": "", "root_run_id": "", "delegation_depth": 0, "delegated_cost": 0.0, "sub_agent_runs": 0,
	}
	run["session_id"], run["user_id"] = traceSession(spans)
	return run
}

// traceSession returns the conversation (session) id and end-user id of a trace: the root
// span's values when it has them, otherwise the first span that names one.
func traceSession(spans []mapper.Span) (string, string) {
	byID := make(map[string]bool, len(spans))
	for i := range spans {
		byID[spans[i].SpanID] = true
	}
	sess, user := "", ""
	for pass := 0; pass < 2; pass++ {
		for i := range spans {
			isRoot := spans[i].ParentSpanID == "" || !byID[spans[i].ParentSpanID]
			if (pass == 0) != isRoot {
				continue
			}
			sess = firstNonEmpty(sess, spans[i].SessionRef)
			user = firstNonEmpty(user, spans[i].UserRef)
		}
	}
	return sess, user
}

// mergeSemconv reports "mixed" when a run uses both legacy and current GenAI names.
func mergeSemconv(acc, next string) string {
	switch {
	case next == "" || next == acc:
		return acc
	case acc == "":
		return next
	case next == "mixed" || acc == "mixed" || (acc == "legacy" && next == "current") || (acc == "current" && next == "legacy"):
		return "mixed"
	}
	return acc
}

func nonNone(s string) string {
	if s == "none" {
		return ""
	}
	return s
}

func round6(f float64) float64 {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return 0
	}
	return math.Round(f*1e6) / 1e6
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func top(m map[string]int) string {
	best, n := "", -1
	for k, v := range m {
		if v > n || (v == n && k < best) {
			best, n = k, v
		}
	}
	return best
}

func maxDepth(spans []mapper.Span, byID map[string]*mapper.Span) int {
	best := 0
	for _, s := range spans {
		d, cur := 1, s
		visited := map[string]bool{s.SpanID: true}
		for i := 0; i < 256 && cur.ParentSpanID != ""; i++ {
			if visited[cur.ParentSpanID] {
				break
			}
			p := byID[cur.ParentSpanID]
			if p == nil {
				break
			}
			visited[p.SpanID] = true
			d++
			cur = *p
		}
		if d > best {
			best = d
		}
	}
	return best
}

func (a *Assembler) spanRows(tenantID string, agent *directory.Agent, dir *directory.Tenant, runID string, spans []mapper.Span) []any {
	owners := make([]*directory.Agent, len(spans))
	runs := make([]string, len(spans))
	for i := range spans {
		owners[i], runs[i] = agent, runID
	}
	return a.spanRowsFor(tenantID, owners, runs, dir, spans)
}

// spanRowsFor writes each span under the agent and run it was attributed to.
func (a *Assembler) spanRowsFor(tenantID string, owners []*directory.Agent, runs []string, dir *directory.Tenant, spans []mapper.Span) []any {
	now := a.Now().UTC()
	rows := make([]any, 0, len(spans))
	sess, _ := traceSession(spans)
	for i, s := range spans {
		agent, runID := owners[i], runs[i]
		cost := 0.0
		if dir != nil && s.Kind == "llm" {
			cost = dir.CostFor(s.Provider, s.Model, s.InputTokens, s.OutputTokens)
		}
		var dur uint64
		if s.StartNano > 0 && s.EndNano > s.StartNano {
			dur = (s.EndNano - s.StartNano) / 1000
		}
		row := map[string]any{"tenant_id": tenantID, "agent_id": agent.AgentID, "trace_id": s.TraceID, "span_id": s.SpanID, "parent_span_id": s.ParentSpanID,
			"run_id": runID, "session_id": firstNonEmpty(sess, s.SessionRef), "name": s.Name, "kind": s.Kind, "operation": s.Operation, "start_ts": ts6(s.StartNano, now), "duration_us": dur,
			"status": s.Status, "status_message": s.StatusMessage, "provider": s.Provider, "model": s.Model, "tool_name": s.Tool,
			"input_tokens": s.InputTokens, "output_tokens": s.OutputTokens, "cost": round6(cost), "attributes": trimAttrs(s.Attributes, 128),
			"content_in": "", "content_out": ""}
		// Content is dropped unless the tenant enabled capture for this agent (FR-TEL-06); kept content is redacted before truncating.
		if agent.ContentCapture && (s.ContentIn != "" || s.ContentOut != "") {
			days := 30
			if agent.ContentRetentionDays != nil && *agent.ContentRetentionDays > 0 {
				days = *agent.ContentRetentionDays
			}
			row["content_in"] = truncate(redact.Redact(truncate(s.ContentIn, 128<<10), nil), 32<<10)
			row["content_out"] = truncate(redact.Redact(truncate(s.ContentOut, 128<<10), nil), 32<<10)
			row["content_expires"] = now.Add(time.Duration(days) * 24 * time.Hour).Format("2006-01-02 15:04:05")
		}
		rows = append(rows, row)
	}
	return rows
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	i := n
	for i > 0 && !utf8.RuneStart(s[i]) {
		i--
	}
	return s[:i]
}

// writeLate stores spans that arrive after their run was finalized; the run row is not rewritten.
func (a *Assembler) writeLate(tenantID string, forced *directory.Agent, de doneEntry, spans []mapper.Span) {
	if len(spans) == 0 {
		return
	}
	dir := a.Dir.Tenant(tenantID)
	agent := forced
	if agent == nil {
		agent, _ = a.resolve(dir, nil, spans)
	}
	if agent == nil {
		agent = de.agent
	}
	if agent == nil {
		return
	}
	runID := de.runID
	if runID == "" {
		runID = spans[0].TraceID
	}
	keep := de.sampled
	if de.runID == "" {
		keep = sampled(spans[0].TraceID, float64(agent.SamplingRate))
	}
	if keep {
		a.W.Add("spans", a.spanRows(tenantID, agent, dir, runID, spans)...)
	}
}

func (a *Assembler) markSeen(tenantID, agentID string, at time.Time, env string) {
	a.seenMu.Lock()
	defer a.seenMu.Unlock()
	m := a.seen[tenantID]
	if m == nil {
		m = map[string]seenInfo{}
		a.seen[tenantID] = m
	}
	if cur, ok := m[agentID]; !ok || at.After(cur.last) || (env != "" && cur.env == "") {
		if ok && cur.last.After(at) {
			at = cur.last
		}
		m[agentID] = seenInfo{last: at, env: firstNonEmpty(env, cur.env)}
	}
}

// reportSeen tells the control plane which agents ran (lifecycle: first production run).
func (a *Assembler) reportSeen(ctx context.Context) {
	a.seenMu.Lock()
	batch := a.seen
	a.seen = map[string]map[string]seenInfo{}
	a.seenMu.Unlock()
	for tenant, m := range batch {
		items := make([]map[string]any, 0, len(m))
		for id, s := range m {
			it := map[string]any{"agent_id": id, "last_run_at": s.last.Format(time.RFC3339Nano)}
			if s.env != "" {
				it["environment"] = s.env
			}
			items = append(items, it)
		}
		for i := 0; i < len(items); i += 5000 {
			j := min(i+5000, len(items))
			if err := a.Dir.Post(ctx, "/internal/agents/seen", tenant, map[string]any{"items": items[i:j]}); err != nil {
				a.Log.Warn("agents/seen report failed; will retry on next tick", "tenant", tenant, "error", err)
				// Re-queue failed items up to maxSeenBuffered so first-production-run transitions are not lost.
				for _, it := range items[i:j] {
					a.seenMu.Lock()
					if len(a.seen[tenant]) >= maxSeenBuffered {
						a.seenMu.Unlock()
						break
					}
					a.seenMu.Unlock()
					id := it["agent_id"].(string)
					if info, ok := m[id]; ok {
						a.markSeen(tenant, id, info.last, info.env)
					}
				}
			}
		}
	}
}
