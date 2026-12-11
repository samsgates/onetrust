using System.Net.Http.Json;
using System.Text;
using System.Text.Json;

namespace ControlTower.Sdk;

/// <summary>Options for <see cref="Gateway"/>. Url and AgentKey default to CT_GATEWAY_URL and CT_AGENT_KEY.</summary>
public sealed record GatewayOptions
{
    public string? Url { get; init; }
    public string? AgentKey { get; init; }
    public TimeSpan Timeout { get; init; } = TimeSpan.FromSeconds(5);
    /// <summary>Only when the gateway cannot be reached. Policy answers are never overridden.</summary>
    public bool FailOpen { get; init; }
    public TimeSpan ApprovalPoll { get; init; } = TimeSpan.FromSeconds(3);
    /// <summary>Set when this agent works for another agent (multi-agent systems).</summary>
    public Delegation? Delegation { get; init; }
}

/// <summary>
/// Runtime decision client for the governed gateway.
/// <code>
/// var gw = new Gateway();   // CT_GATEWAY_URL, CT_AGENT_KEY
/// await gw.CheckAsync(DecideRequest.ToolCall("servicenow.update_incident", "write", new Dictionary&lt;string, object?&gt; { ["priority"] = 1 }));
/// </code>
/// </summary>
public sealed class Gateway
{
    static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    readonly HttpClient _http;
    readonly GatewayOptions _o;
    readonly string _key;
    public string Url { get; }

    public Gateway(GatewayOptions? options = null, HttpClient? http = null)
    {
        _o = options ?? new GatewayOptions();
        Url = (_o.Url ?? Environment.GetEnvironmentVariable("CT_GATEWAY_URL") ?? "").TrimEnd('/');
        _key = _o.AgentKey ?? Environment.GetEnvironmentVariable("CT_AGENT_KEY") ?? "";
        if (Url.Length == 0 || _key.Length == 0) throw new ArgumentException("gateway url and agent key are required (CT_GATEWAY_URL, CT_AGENT_KEY)");
        _http = http ?? new HttpClient();
    }

    HttpRequestMessage Req(HttpMethod m, string path, object? body = null)
    {
        var r = new HttpRequestMessage(m, Url + path);
        foreach (var (k, v) in ProxyHeaders()) r.Headers.TryAddWithoutValidation(k, v);
        if (body is not null) r.Content = new StringContent(JsonSerializer.Serialize(body, Json), Encoding.UTF8, "application/json");
        return r;
    }

    /// <summary>The delegation this client works under, or null.</summary>
    public Delegation? Delegation => _o.Delegation;

    /// <summary>Headers for model or MCP calls through the gateway proxy: the agent key plus delegation.</summary>
    public IReadOnlyDictionary<string, string> ProxyHeaders()
    {
        var h = new Dictionary<string, string> { ["x-agent-key"] = _key };
        if (_o.Delegation is not null) foreach (var (k, v) in _o.Delegation.Headers()) h[k] = v;
        return h;
    }

    /// <summary>A client for a sub-agent running in this process, with the context DelegateAsync returned.</summary>
    public Gateway ForSubAgent(string subAgentKey, Delegation ctx) => new(_o with { Url = Url, AgentKey = subAgentKey, Delegation = ctx }, _http);

    /// <summary>
    /// Asks before handing work to a sub-agent (id or slug). Throws <see cref="BlockedException"/> when the
    /// gateway refuses (not a registered member, too deep, too many sub-agents in this run, a loop or a
    /// policy), waits for a person when approval is needed, and returns the sub-agent's context.
    /// </summary>
    public async Task<Delegation> DelegateAsync(string targetAgent, string? traceId = null, CancellationToken ct = default)
    {
        var d = await CheckAsync(DecideRequest.Delegate(targetAgent) with { TraceId = traceId }, ct).ConfigureAwait(false);
        var ctx = d.Delegation?.Headers is { } h ? Sdk.Delegation.FromHeaders(h) : null;
        return ctx ?? throw new BlockedException(d with { Result = "deny", Reasons = new() { "gateway returned no delegation context" } });
    }

    /// <summary>Asks for a decision without enforcing it.</summary>
    public async Task<Decision> DecideAsync(DecideRequest request, CancellationToken ct = default)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(_o.Timeout);
        HttpResponseMessage res;
        try
        {
            res = await _http.SendAsync(Req(HttpMethod.Post, "/v1/decide", request.ToJson()), cts.Token).ConfigureAwait(false);
        }
        catch (Exception e) when (e is HttpRequestException || (e is TaskCanceledException && !ct.IsCancellationRequested))
        {
            if (_o.FailOpen) return new Decision { Result = "allow", Reasons = new() { "gateway unreachable; failing open by caller choice" } };
            throw new GatewayException($"gateway unreachable: {e.Message}", 0, e);
        }
        using (res)
        {
            var status = (int)res.StatusCode;
            if (status >= 500 && _o.FailOpen) return new Decision { Result = "allow", Reasons = new() { $"gateway error {status}; failing open by caller choice" } };
            if (status >= 300) throw new GatewayException($"gateway {status}: {await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false)}", status);
            var d = await res.Content.ReadFromJsonAsync<Decision>(Json, ct).ConfigureAwait(false) ?? throw new GatewayException("empty gateway answer", status);
            return d with { Reasons = d.Reasons ?? new() };
        }
    }

    /// <summary>Status of an approval hold: pending, approved, rejected, expired or cancelled.</summary>
    public async Task<string> HoldStatusAsync(string requestId, CancellationToken ct = default)
    {
        using var res = await _http.SendAsync(Req(HttpMethod.Get, "/v1/holds/" + Uri.EscapeDataString(requestId)), ct).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) throw new GatewayException($"gateway {(int)res.StatusCode}", (int)res.StatusCode);
        using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false));
        return doc.RootElement.TryGetProperty("status", out var s) ? s.GetString() ?? "pending" : "pending";
    }

    /// <summary>Waits until a person decides a held call. Returns an allow decision or throws <see cref="BlockedException"/>.</summary>
    public async Task<Decision> WaitForApprovalAsync(Decision d, TimeSpan? maxWait = null, CancellationToken ct = default)
    {
        if (d.Result != "require_approval" || d.Approval?.RequestId is null) return d;
        var limit = maxWait ?? TimeSpan.FromSeconds(d.Approval.TimeoutS ?? 900);
        var deadline = DateTime.UtcNow + limit;
        while (DateTime.UtcNow < deadline)
        {
            var st = await HoldStatusAsync(d.Approval.RequestId, ct).ConfigureAwait(false);
            if (st == "approved") return d with { Result = "allow", Reasons = new() { "approved by a person" }, Approval = d.Approval with { Status = st } };
            if (st is "rejected" or "expired" or "cancelled") throw new BlockedException(d with { Result = "deny", Reasons = new() { $"approval {st}" }, Approval = d.Approval with { Status = st } });
            await Task.Delay(_o.ApprovalPoll, ct).ConfigureAwait(false);
        }
        if (d.Approval.OnTimeout == "allow") return d with { Result = "allow", Reasons = new() { "approval timed out; policy allows on timeout" } };
        throw new ApprovalTimeoutException(d with { Result = "deny", Reasons = new() { "approval timed out" } });
    }

    /// <summary>The governed URL of a registered MCP server; use it with <see cref="ProxyHeaders"/>.</summary>
    public string McpUrl(string server) => $"{Url}/mcp/{Uri.EscapeDataString(server)}";

    /// <summary>Checks one MCP tool call made directly to the server; throws when refused.</summary>
    public Task<Decision> CheckMcpToolAsync(string server, string tool, IReadOnlyDictionary<string, object?>? arguments = null, string? operation = null, CancellationToken ct = default) =>
        CheckAsync(DecideRequest.McpToolCall(server, tool, operation, arguments), ct);

    /// <summary>DecideAsync plus enforcement: waits for approvals and throws on deny or throttle.</summary>
    public async Task<Decision> CheckAsync(DecideRequest request, CancellationToken ct = default)
    {
        var d = await DecideAsync(request, ct).ConfigureAwait(false);
        if (d.Result == "require_approval") return await WaitForApprovalAsync(d, null, ct).ConfigureAwait(false);
        if (!d.Allowed) throw new BlockedException(d);
        return d;
    }

    /// <summary>Governs a tool: every call is checked first. <paramref name="resource"/> maps the argument to resource attributes.</summary>
    public Func<TArg, Task<TResult>> GuardTool<TArg, TResult>(string tool, Func<TArg, Task<TResult>> fn, string? operation = null, Func<TArg, IReadOnlyDictionary<string, object?>>? resource = null) =>
        async arg =>
        {
            await CheckAsync(DecideRequest.ToolCall(tool, operation, resource?.Invoke(arg))).ConfigureAwait(false);
            return await fn(arg).ConfigureAwait(false);
        };
}
