using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace ControlTower.Sdk;

/// <summary>
/// Control-plane API client for systems of record: business outcome events, human-in-the-loop
/// time, agents and MCP server registry. Authenticate with an API client key
/// (sk.&lt;client_id&gt;.&lt;secret&gt;); CT_API_URL and CT_API_KEY.
/// </summary>
public sealed class ControlPlane : IDisposable
{
    static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    readonly HttpClient _http;
    readonly bool _ownsHttp;
    readonly string _key;
    readonly TimeSpan _timeout;
    public string Url { get; }

    public ControlPlane(string? url = null, string? apiKey = null, HttpClient? http = null, TimeSpan? timeout = null)
    {
        Url = (url ?? Environment.GetEnvironmentVariable("CT_API_URL") ?? "").Trim().TrimEnd('/');
        _key = (apiKey ?? Environment.GetEnvironmentVariable("CT_API_KEY") ?? "").Trim();
        if (Url.Length == 0 || _key.Length == 0) throw new ArgumentException("api url and key are required (CT_API_URL, CT_API_KEY)");
        if (_key.AsSpan().IndexOfAny('\r', '\n', '\0') >= 0) throw new ArgumentException("apiKey contains invalid control characters");
        _timeout = timeout ?? TimeSpan.FromSeconds(30);
        if (_timeout <= TimeSpan.Zero) throw new ArgumentOutOfRangeException(nameof(timeout), "timeout must be positive");
        _ownsHttp = http is null;
        _http = http ?? new HttpClient(new SocketsHttpHandler { PooledConnectionLifetime = TimeSpan.FromMinutes(2) });
    }

    public void Dispose()
    {
        if (_ownsHttp) _http.Dispose();
    }

    async Task<string> SendAsync(HttpMethod method, string path, object? body, CancellationToken ct)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(_timeout);
        using var req = new HttpRequestMessage(method, Url + path);
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _key);
        if (method == HttpMethod.Post) req.Headers.Add("idempotency-key", Guid.NewGuid().ToString());
        if (body is not null) req.Content = new StringContent(JsonSerializer.Serialize(body, Json), Encoding.UTF8, "application/json");
        using var res = await _http.SendAsync(req, cts.Token).ConfigureAwait(false);
        var text = await res.Content.ReadAsStringAsync(cts.Token).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) throw new GatewayException($"{method} {path} failed with {(int)res.StatusCode}: {text}", (int)res.StatusCode);
        return text;
    }

    /// <summary>Sends business events (system, object, record_id, event_type, ts, fields).</summary>
    public async Task<int> SendEventsAsync(IEnumerable<IDictionary<string, object?>> events, CancellationToken ct = default)
    {
        var sent = 0;
        foreach (var chunk in events.Select(e =>
        {
            var c = new Dictionary<string, object?>(e);
            if (!c.TryGetValue("ts", out var ts) || ts is null) c["ts"] = DateTimeOffset.UtcNow.ToString("o");
            if (!c.TryGetValue("fields", out var fields) || fields is null) c["fields"] = new Dictionary<string, object?>();
            return c;
        }).Chunk(5000))
        {
            await SendAsync(HttpMethod.Post, "/v1/events", new { events = chunk }, ct).ConfigureAwait(false);
            sent += chunk.Length;
        }
        return sent;
    }

    /// <summary>One outcome event tied to an agent run by its outcome reference.</summary>
    public Task OutcomeAsync(string system, string obj, string recordId, string eventType, string? outcomeRef = null, string? agentId = null,
        IDictionary<string, object?>? fields = null, CancellationToken ct = default)
    {
        var e = new Dictionary<string, object?> { ["system"] = system, ["object"] = obj, ["record_id"] = recordId, ["event_type"] = eventType, ["fields"] = fields ?? new Dictionary<string, object?>() };
        if (outcomeRef is not null) e["outcome_ref"] = outcomeRef;
        if (agentId is not null) e["agent_id"] = agentId;
        return SendEventsAsync(new[] { e }, ct);
    }

    /// <summary>Human-in-the-loop time: kind is approval, correction, takeover or review.</summary>
    public Task HitlAsync(string personId, string agentId, string kind, double minutes, CancellationToken ct = default) =>
        HitlBatchAsync(new[] { new Dictionary<string, object?> {
            ["person_id"] = personId, ["agent_id"] = agentId, ["kind"] = kind, ["minutes"] = minutes, ["occurred_at"] = DateTimeOffset.UtcNow.ToString("o"), ["source"] = "api" } }, ct);

    /// <summary>Sends a batch of human-in-the-loop records in chunks of 5,000.</summary>
    public async Task HitlBatchAsync(IEnumerable<IDictionary<string, object?>> records, CancellationToken ct = default)
    {
        foreach (var chunk in records.Select(r =>
        {
            var c = new Dictionary<string, object?>(r);
            if (!c.TryGetValue("occurred_at", out var ts) || ts is null) c["occurred_at"] = DateTimeOffset.UtcNow.ToString("o");
            if (!c.TryGetValue("source", out var src) || src is null) c["source"] = "api";
            return c;
        }).Chunk(5000))
        {
            await SendAsync(HttpMethod.Post, "/v1/hitl-records", new { records = chunk }, ct).ConfigureAwait(false);
        }
    }

    /// <summary>
    /// End-user feedback (thumbs up or down, a label or a score) on a trace, span or session. The trace id is the
    /// OpenTelemetry trace id (32 hex characters). With a user id, a user's later vote replaces their earlier one.
    /// </summary>
    public async Task<JsonElement> FeedbackAsync(string? traceId = null, bool? positive = null, string? comment = null, string? userId = null,
        string? sessionId = null, string? spanId = null, string? label = null, double? score = null, string name = "user_feedback",
        string? agentId = null, CancellationToken ct = default)
    {
        if (string.IsNullOrEmpty(traceId) && string.IsNullOrEmpty(sessionId)) throw new ArgumentException("traceId or sessionId is required");
        var body = new Dictionary<string, object?> { ["name"] = name };
        if (positive is not null) label = positive.Value ? "thumbs_up" : "thumbs_down";
        void Put(string k, object? v) { if (v is not null) body[k] = v; }
        Put("trace_id", traceId); Put("span_id", spanId); Put("session_id", sessionId); Put("label", label); Put("score", score);
        Put("comment", comment); Put("user_id", userId); Put("agent_id", agentId);
        using var doc = JsonDocument.Parse(await SendAsync(HttpMethod.Post, "/v1/feedback", body, ct).ConfigureAwait(false));
        return doc.RootElement.Clone();
    }

    /// <summary>Registered MCP servers, optionally filtered by status.</summary>
    public async Task<JsonElement> McpServersAsync(string? status = null, CancellationToken ct = default)
    {
        var path = "/v1/mcp-servers" + (string.IsNullOrWhiteSpace(status) ? "" : $"?status={Uri.EscapeDataString(status)}");
        using var doc = JsonDocument.Parse(await SendAsync(HttpMethod.Get, path, null, ct).ConfigureAwait(false));
        return doc.RootElement.TryGetProperty("items", out var items) ? items.Clone() : doc.RootElement.Clone();
    }

    /// <summary>Registers an MCP server with its tool catalogue.</summary>
    public async Task<JsonElement> RegisterMcpServerAsync(object server, CancellationToken ct = default)
    {
        using var doc = JsonDocument.Parse(await SendAsync(HttpMethod.Post, "/v1/mcp-servers", server, ct).ConfigureAwait(false));
        return doc.RootElement.Clone();
    }

    /// <summary>Submits an MCP server for approval.</summary>
    public async Task<JsonElement> SubmitMcpServerAsync(string idOrSlug, IEnumerable<string>? tools = null, string? note = null, CancellationToken ct = default)
    {
        var body = new Dictionary<string, object?>();
        if (tools is not null) body["tools"] = tools;
        if (note is not null) body["note"] = note;
        using var doc = JsonDocument.Parse(await SendAsync(HttpMethod.Post, $"/v1/mcp-servers/{Uri.EscapeDataString(idOrSlug)}/submit", body, ct).ConfigureAwait(false));
        return doc.RootElement.Clone();
    }

    /// <summary>Usage metrics per tool and agent for one MCP server.</summary>
    public async Task<JsonElement> McpUsageAsync(string idOrSlug, int hours = 168, CancellationToken ct = default)
    {
        using var doc = JsonDocument.Parse(await SendAsync(HttpMethod.Get, $"/v1/mcp-servers/{Uri.EscapeDataString(idOrSlug)}/usage?hours={Math.Max(1, hours)}", null, ct).ConfigureAwait(false));
        return doc.RootElement.Clone();
    }
}
